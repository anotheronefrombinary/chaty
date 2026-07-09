/**
 * Traversal-safe storage for raw document content (SPEC §7.1).
 *
 * Layout: UPLOADS_DIR/<tenantId>/<documentId>.<txt|pdf>. Both path segments
 * are SERVER-GENERATED uuids — client-supplied names never touch the
 * filesystem. Belt-and-suspenders anyway: every path is validated as a uuid
 * pair AND resolved-and-prefix-checked against UPLOADS_DIR before any
 * read/write/delete, so a corrupted storage_path row can never escape the
 * uploads root.
 */
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { CoreError } from "../products/errors";

const uuidSchema = z.uuid();

export type StorageExtension = "txt" | "pdf";

/** UPLOADS_DIR from the environment, resolved absolute. Read lazily per call. */
export function uploadsRoot(): string {
  const dir = process.env["UPLOADS_DIR"];
  if (!dir || dir.trim() === "") {
    throw new CoreError(
      "config",
      "UPLOADS_DIR is not set — configure the uploads directory (see /var/chaty/.env) before storing documents.",
    );
  }
  return path.resolve(dir.trim());
}

/** Throws unless `candidate` resolves strictly inside the uploads root. */
function assertInsideRoot(candidate: string, root: string): string {
  const resolved = path.resolve(candidate);
  if (!resolved.startsWith(root + path.sep)) {
    throw new CoreError(
      "validation",
      "document storage path escapes the uploads directory",
    );
  }
  return resolved;
}

/**
 * Absolute storage path for a document's raw content. tenantId and
 * documentId must be uuids (they are always server-generated — this guard
 * exists so a probe can never smuggle "../" through either segment).
 */
export function documentStoragePath(
  tenantId: string,
  documentId: string,
  extension: StorageExtension,
): string {
  if (!uuidSchema.safeParse(tenantId).success) {
    throw new CoreError("validation", "storage path: tenantId must be a uuid");
  }
  if (!uuidSchema.safeParse(documentId).success) {
    throw new CoreError(
      "validation",
      "storage path: documentId must be a uuid",
    );
  }
  const root = uploadsRoot();
  return assertInsideRoot(
    path.join(root, tenantId.toLowerCase(), `${documentId.toLowerCase()}.${extension}`),
    root,
  );
}

/** Persist raw content, creating the tenant directory on first write. */
export async function writeDocumentFile(
  storagePath: string,
  data: Uint8Array | string,
): Promise<void> {
  const resolved = assertInsideRoot(storagePath, uploadsRoot());
  await mkdir(path.dirname(resolved), { recursive: true });
  await writeFile(resolved, data);
}

/**
 * Remove a stored file. Missing files are fine (force) — a failed create may
 * never have written one. Refuses (throws) on any path outside UPLOADS_DIR:
 * we only ever write inside it, so anything else is row corruption, and this
 * function must not become an arbitrary-delete gadget.
 */
export async function removeDocumentFile(
  storagePath: string | null,
): Promise<void> {
  if (storagePath === null || storagePath.trim() === "") return;
  const resolved = assertInsideRoot(storagePath, uploadsRoot());
  await rm(resolved, { force: true });
}
