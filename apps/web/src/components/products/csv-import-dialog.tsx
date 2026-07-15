"use client";

import * as React from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, FileSpreadsheet, TriangleAlert } from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Select } from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  CSV_FIELDS,
  MAX_IMPORT_ROWS,
  guessCsvField,
  importProductsCsv,
  parseCsv,
  type CsvField,
  type CsvImportPayload,
  type ImportProductsResult,
  type ProductCsvMapping,
} from "@/lib/products";

type Step = "file" | "map" | "preview" | "result";

interface ParsedCsv {
  fileName: string;
  headers: string[];
  /** raw parseCsv output — header row included (the API contract) */
  rows: string[][];
}

interface CsvImportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const PREVIEW_ROWS = 5;

export function CsvImportDialog({ open, onOpenChange }: CsvImportDialogProps) {
  const queryClient = useQueryClient();

  const [step, setStep] = React.useState<Step>("file");
  const [parsed, setParsed] = React.useState<ParsedCsv | null>(null);
  /** per detected column: which product field it feeds ("" = ignore) */
  const [mapping, setMapping] = React.useState<(CsvField | "")[]>([]);
  const [fileError, setFileError] = React.useState<string | null>(null);
  const [mapError, setMapError] = React.useState<string | null>(null);
  const [result, setResult] = React.useState<ImportProductsResult | null>(null);

  const resetWizard = React.useCallback(() => {
    setStep("file");
    setParsed(null);
    setMapping([]);
    setFileError(null);
    setMapError(null);
    setResult(null);
  }, []);

  function handleOpenChange(next: boolean) {
    onOpenChange(next);
    if (!next) resetWizard();
  }

  // -------------------------------------------------------------- file step

  async function handleFile(file: File) {
    setFileError(null);
    try {
      const text = await file.text();
      const rows = parseCsv(text);
      const headers = rows[0];
      if (!headers || headers.length === 0 || rows.length < 2) {
        setFileError(
          "That file has no data rows. Expected a header line plus at least one product.",
        );
        return;
      }
      if (rows.length - 1 > MAX_IMPORT_ROWS) {
        setFileError(
          `Too many rows: ${rows.length - 1}. The limit is ${MAX_IMPORT_ROWS} products per import — split the file and run it twice.`,
        );
        return;
      }
      // Auto-guess the mapping; each product field claimed at most once.
      const claimed = new Set<CsvField>();
      const guessed = headers.map((header) => {
        const guess = guessCsvField(header);
        if (guess && !claimed.has(guess)) {
          claimed.add(guess);
          return guess;
        }
        return "" as const;
      });
      setParsed({ fileName: file.name, headers, rows });
      setMapping(guessed);
      setStep("map");
    } catch (error) {
      setFileError(
        error instanceof Error
          ? `Could not parse the file — ${error.message}`
          : "Could not parse the file as CSV.",
      );
    }
  }

  // --------------------------------------------------------------- map step

  const fieldToColumn = React.useMemo(() => {
    const map = new Map<CsvField, number>();
    mapping.forEach((field, index) => {
      if (field !== "") map.set(field, index);
    });
    return map;
  }, [mapping]);

  function validateMapping(): boolean {
    if (!parsed) return false;

    const used = mapping.filter((field) => field !== "");
    const duplicates = used.filter(
      (field, index) => used.indexOf(field) !== index,
    );
    if (duplicates.length > 0) {
      const labels = [...new Set(duplicates)]
        .map(
          (dup) => CSV_FIELDS.find((field) => field.key === dup)?.label ?? dup,
        )
        .join(", ");
      setMapError(`Each field can be mapped to only one column: ${labels}`);
      return false;
    }
    for (const field of CSV_FIELDS) {
      if (field.required && !fieldToColumn.has(field.key)) {
        setMapError(`Map a column to “${field.label}” to continue.`);
        return false;
      }
    }
    // The API resolves columns by header name — mapped headers must be
    // non-empty and unambiguous within the file.
    for (const [field, columnIndex] of fieldToColumn) {
      const header = (parsed.headers[columnIndex] ?? "").trim();
      if (header === "") {
        setMapError(
          `The column mapped to “${field}” has an empty header — fix the file's first row.`,
        );
        return false;
      }
      if (
        parsed.headers.findIndex((h) => h.trim() === header) !== columnIndex
      ) {
        setMapError(
          `The header “${header}” appears more than once in the file — rename the duplicate column and re-upload.`,
        );
        return false;
      }
    }
    setMapError(null);
    return true;
  }

  // ----------------------------------------------------------- preview/send

  const importMutation = useMutation({
    mutationFn: (payload: CsvImportPayload) => importProductsCsv(payload),
    onSuccess: async (data) => {
      setResult(data);
      setStep("result");
      if (data.errors.length === 0) {
        toast.success(
          `Imported ${data.created + data.updated} products from CSV`,
        );
      }
      await queryClient.invalidateQueries({ queryKey: ["products"] });
    },
    onError: (error) => {
      toast.error(
        error instanceof Error ? error.message : "Import failed — try again",
      );
    },
  });

  function submitImport() {
    if (!parsed) return;
    const payloadMapping: Record<string, string> = {};
    fieldToColumn.forEach((columnIndex, field) => {
      const header = parsed.headers[columnIndex];
      if (header !== undefined) payloadMapping[field] = header;
    });
    importMutation.mutate({
      mapping: payloadMapping as unknown as ProductCsvMapping,
      rows: parsed.rows,
    });
  }

  const mappedFields = CSV_FIELDS.filter((field) =>
    fieldToColumn.has(field.key),
  );
  const dataRows = parsed ? parsed.rows.slice(1) : [];
  const previewRows = dataRows.slice(0, PREVIEW_ROWS);

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        className="max-w-2xl"
        disableOutsideClose={importMutation.isPending}
      >
        <DialogHeader>
          <DialogTitle>Import products from CSV</DialogTitle>
          <DialogDescription>
            {step === "file" &&
              "Upload a CSV export from your store or spreadsheet."}
            {step === "map" &&
              "Tell us what each column means — we guessed where we could."}
            {step === "preview" && "Check the first rows before importing."}
            {step === "result" && "Import finished."}
          </DialogDescription>
        </DialogHeader>

        {/* Step indicator */}
        <ol className="flex items-center gap-2 text-xs text-muted-foreground">
          {(
            [
              ["file", "File"],
              ["map", "Columns"],
              ["preview", "Preview"],
              ["result", "Result"],
            ] as const
          ).map(([key, label], index) => (
            <li key={key} className="flex items-center gap-2">
              {index > 0 && <span aria-hidden>→</span>}
              <span
                className={
                  step === key ? "font-medium text-foreground" : undefined
                }
              >
                {label}
              </span>
            </li>
          ))}
        </ol>

        {step === "file" && (
          <div className="flex flex-col gap-3">
            <label
              htmlFor="csv-file"
              className="flex cursor-pointer flex-col items-center gap-2 rounded-lg border border-dashed border-border p-10 text-center transition-colors hover:bg-accent/40"
            >
              <FileSpreadsheet
                className="size-8 text-muted-foreground"
                aria-hidden
              />
              <span className="text-sm font-medium">Choose a CSV file</span>
              <span className="max-w-sm text-xs text-muted-foreground">
                First row must be column headers. Rows import as simple
                products in your workspace currency; re-imports update
                existing products by SKU. Weight and dimensions are integer
                grams / millimeters — no unit conversion. Category takes a
                path like “Shoes &gt; Boots”; tags are ;-separated.
              </span>
              <input
                id="csv-file"
                type="file"
                accept=".csv,text/csv"
                className="sr-only"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) void handleFile(file);
                  event.target.value = "";
                }}
              />
            </label>
            {fileError && (
              <p role="alert" className="text-sm text-destructive">
                {fileError}
              </p>
            )}
          </div>
        )}

        {step === "map" && parsed && (
          <div className="flex flex-col gap-3">
            <p className="text-sm text-muted-foreground">
              <span className="font-medium text-foreground">
                {parsed.fileName}
              </span>{" "}
              — {dataRows.length} rows, {parsed.headers.length} columns
            </p>
            <div className="max-h-72 overflow-y-auto rounded-lg border border-border">
              <Table>
                <TableHeader>
                  <TableRow className="hover:bg-transparent">
                    <TableHead>CSV column</TableHead>
                    <TableHead>Sample</TableHead>
                    <TableHead className="w-48">Maps to</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {parsed.headers.map((header, index) => (
                    <TableRow key={`${header}-${index}`}>
                      <TableCell className="font-medium">{header}</TableCell>
                      <TableCell className="max-w-40 truncate text-muted-foreground">
                        {dataRows[0]?.[index] ?? ""}
                      </TableCell>
                      <TableCell>
                        <Select
                          aria-label={`Field for column ${header}`}
                          value={mapping[index] ?? ""}
                          onChange={(event) => {
                            const value = event.target.value as CsvField | "";
                            setMapping((previous) => {
                              const next = [...previous];
                              next[index] = value;
                              return next;
                            });
                            setMapError(null);
                          }}
                        >
                          <option value="">Ignore</option>
                          {CSV_FIELDS.map((field) => (
                            <option key={field.key} value={field.key}>
                              {field.label}
                              {field.required ? " *" : ""}
                            </option>
                          ))}
                        </Select>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>

            {mapError && (
              <p role="alert" className="text-sm text-destructive">
                {mapError}
              </p>
            )}

            <DialogFooter>
              <Button variant="outline" onClick={resetWizard}>
                Back
              </Button>
              <Button
                onClick={() => {
                  if (validateMapping()) setStep("preview");
                }}
              >
                Continue
              </Button>
            </DialogFooter>
          </div>
        )}

        {step === "preview" && parsed && (
          <div className="flex flex-col gap-3">
            <div className="max-h-72 overflow-y-auto rounded-lg border border-border">
              <Table>
                <TableHeader>
                  <TableRow className="hover:bg-transparent">
                    {mappedFields.map((field) => (
                      <TableHead key={field.key}>{field.label}</TableHead>
                    ))}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {previewRows.map((row, rowIndex) => (
                    <TableRow key={rowIndex}>
                      {mappedFields.map((field) => {
                        const columnIndex = fieldToColumn.get(field.key);
                        return (
                          <TableCell key={field.key} className="max-w-48 truncate">
                            {columnIndex == null ? "" : (row[columnIndex] ?? "")}
                          </TableCell>
                        );
                      })}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
            <p className="text-sm text-muted-foreground">
              Showing {previewRows.length} of {dataRows.length} rows. Prices
              import in your workspace currency.
            </p>
            <DialogFooter>
              <Button
                variant="outline"
                onClick={() => setStep("map")}
                disabled={importMutation.isPending}
              >
                Back
              </Button>
              <Button onClick={submitImport} disabled={importMutation.isPending}>
                {importMutation.isPending
                  ? "Importing…"
                  : `Import ${dataRows.length} rows`}
              </Button>
            </DialogFooter>
          </div>
        )}

        {step === "result" && result && (
          <div className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center gap-2">
              {result.errors.length === 0 ? (
                <CheckCircle2 className="size-5 text-success" aria-hidden />
              ) : (
                <TriangleAlert className="size-5 text-warning" aria-hidden />
              )}
              <Badge variant="success">{result.created} created</Badge>
              <Badge variant="secondary">{result.updated} updated</Badge>
              {result.errors.length > 0 && (
                <Badge variant="destructive">
                  {result.errors.length} failed
                </Badge>
              )}
            </div>

            {result.errors.length > 0 && (
              <div className="max-h-60 overflow-y-auto rounded-lg border border-border">
                <Table>
                  <TableHeader>
                    <TableRow className="hover:bg-transparent">
                      <TableHead className="w-20">Line</TableHead>
                      <TableHead>Problem</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {result.errors.map((error, index) => (
                      <TableRow key={`${error.line}-${index}`}>
                        <TableCell className="align-top tabular-nums">
                          {error.line}
                        </TableCell>
                        <TableCell className="text-destructive">
                          {error.reason}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}

            <DialogFooter>
              <Button variant="outline" onClick={resetWizard}>
                Import another file
              </Button>
              <Button onClick={() => handleOpenChange(false)}>Done</Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
