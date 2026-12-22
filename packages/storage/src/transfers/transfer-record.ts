import { Clock, Effect, FileSystem, Path, Schema } from "effect";
import { storageError } from "../storage-error/storage-error";

const common = {
  subject: Schema.NonEmptyString,
  clientId: Schema.NonEmptyString,
  slug: Schema.NonEmptyString,
};
export const UploadTransfer = Schema.Struct({
  ...common,
  kind: Schema.Literal("upload"),
  clientName: Schema.NonEmptyString,
  title: Schema.NullOr(Schema.String),
  collection: Schema.NullOr(Schema.String),
  maxBytes: Schema.Int,
});
export const DownloadTransfer = Schema.Struct({
  ...common,
  kind: Schema.Literal("download"),
  seq: Schema.Int,
  identity: Schema.NonEmptyString,
});
export const TransferInput = Schema.Union([UploadTransfer, DownloadTransfer]);
export const Transfer = Schema.Struct({
  id: Schema.NonEmptyString,
  expiresAt: Schema.Finite,
  input: TransferInput,
  totalBytes: Schema.optional(Schema.Int),
});
export type TransferInput = typeof TransferInput.Type;
export type Transfer = typeof Transfer.Type;
export type UploadGrant = Transfer & { input: typeof UploadTransfer.Type };

export const invalid = () => storageError("invalid_transfer", "Transfer unavailable", 404);
export const ioError = () => storageError("transfer_io", "Cannot store transfer state", 500);
export const validId = (id: string) => /^[a-f0-9-]{36}$/.test(id);

export const readTransfer = Effect.fn("Storage.readTransfer")(function* (
  dataDir: string,
  id: string,
  kind: "upload" | "download",
) {
  if (!validId(id)) return yield* invalid();
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(dataDir, "mcp-transfers", `${id}.json`);
  const info = yield* fs.stat(file).pipe(Effect.mapError(invalid));
  if (info.size > 4096n) return yield* invalid();
  const grant = yield* fs
    .readFileString(file)
    .pipe(
      Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Transfer))),
      Effect.mapError(invalid),
    );
  const now = yield* Clock.currentTimeMillis;
  if (grant.id !== id || grant.input.kind !== kind || grant.expiresAt <= now)
    return yield* invalid();
  return grant;
});

export const reserveUpload = Effect.fn("Storage.reserveUpload")(function* (
  dataDir: string,
  id: string,
) {
  const grant = yield* readTransfer(dataDir, id, "upload");
  if (grant.input.kind !== "upload") return yield* invalid();
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs
    .writeFileString(path.join(dataDir, "mcp-transfers", `${id}.used`), "", {
      flag: "wx",
      mode: 0o600,
    })
    .pipe(
      Effect.mapError(() => storageError("transfer_consumed", "Upload already attempted", 409)),
    );
  return { ...grant, input: grant.input };
});
