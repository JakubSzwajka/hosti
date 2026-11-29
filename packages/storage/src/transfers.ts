import {
  Clock,
  Context,
  Effect,
  FileSystem,
  Layer,
  Path,
  Schema,
  type Scope,
  type Stream,
} from "effect";
import * as Crypto from "effect/Crypto";
import { PUSH_LIMITS, isValidSlug, readCollection } from "@hosti/shared";
import { storageError, type StorageError } from "./storage-error";
import { StagingSpace } from "./staging-space";
import {
  TransferInput,
  ioError,
  readTransfer,
  reserveUpload,
  type Transfer,
  type UploadGrant,
} from "./internal/transfer-record";
import { allocation, sweepTransfers } from "./internal/transfer-staging";
import { prepareUpload, type PreparedUpload, type UploadRange } from "./internal/upload-session";

export {
  UploadTransfer,
  DownloadTransfer,
  type Transfer,
  type TransferInput,
} from "./internal/transfer-record";
export type { UploadRange } from "./internal/upload-session";
export const TRANSFER_TTL_MS = 600_000;
export const MAX_TRANSFERS = 256;

const issueTransfer = Effect.fn("Storage.issueTransfer")(function* (
  dataDir: string,
  input: TransferInput,
) {
  const decoded = yield* Schema.decodeEffect(TransferInput)(input).pipe(
    Effect.mapError(() => storageError("bad_metadata", "Invalid transfer metadata", 400)),
  );
  if (
    !isValidSlug(decoded.slug) ||
    decoded.subject.length > 256 ||
    decoded.clientId.length > 256 ||
    (decoded.kind === "upload" &&
      (Array.from(decoded.clientName).length > 80 ||
        (decoded.title?.length ?? 0) > 200 ||
        (decoded.collection !== null && readCollection(decoded.collection) === undefined) ||
        decoded.maxBytes < 1 ||
        decoded.maxBytes > PUSH_LIMITS.maxCompressedBytes))
  )
    return yield* storageError("bad_metadata", "Invalid transfer metadata", 400);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const crypto = yield* Crypto.Crypto;
  const root = path.join(dataDir, "mcp-transfers");
  yield* fs.makeDirectory(root, { recursive: true, mode: 0o700 }).pipe(Effect.mapError(ioError));
  const now = yield* Clock.currentTimeMillis;
  const id = yield* crypto.randomUUIDv4.pipe(Effect.mapError(ioError));
  const grant = { id, expiresAt: now + TRANSFER_TTL_MS, input: decoded };
  return yield* allocation.withPermit(
    Effect.gen(function* () {
      if ((yield* sweepTransfers(root, now)) >= MAX_TRANSFERS)
        return yield* storageError("transfer_limit", "Transfer capacity reached. Retry later", 429);
      yield* fs
        .writeFileString(path.join(root, `${id}.json`), JSON.stringify(grant), {
          flag: "wx",
          mode: 0o600,
        })
        .pipe(Effect.mapError(ioError));
      return grant;
    }),
  );
});

export class Transfers extends Context.Service<
  Transfers,
  {
    issue(dataDir: string, input: TransferInput): Effect.Effect<Transfer, StorageError>;
    prepareUpload(
      dataDir: string,
      id: string,
      source: Stream.Stream<Uint8Array, StorageError>,
      range: UploadRange | null,
    ): Effect.Effect<PreparedUpload, StorageError, Scope.Scope>;
    read(
      dataDir: string,
      id: string,
      kind: "upload" | "download",
    ): Effect.Effect<Transfer, StorageError>;
    reserveUpload(dataDir: string, id: string): Effect.Effect<UploadGrant, StorageError>;
  }
>()("@hosti/storage/Transfers") {
  static readonly layer = Layer.effect(
    Transfers,
    Effect.gen(function* () {
      const dependencies = (yield* Effect.context<
        FileSystem.FileSystem | Path.Path | Crypto.Crypto | StagingSpace
      >()).pipe(Context.pick(FileSystem.FileSystem, Path.Path, Crypto.Crypto, StagingSpace));
      return Transfers.of({
        prepareUpload: (dataDir, id, source, range) =>
          prepareUpload(dataDir, id, source, range).pipe(Effect.provideContext(dependencies)),
        issue: (dataDir, input) =>
          issueTransfer(dataDir, input).pipe(Effect.provideContext(dependencies)),
        read: (dataDir, id, kind) =>
          readTransfer(dataDir, id, kind).pipe(Effect.provideContext(dependencies)),
        reserveUpload: (dataDir, id) =>
          reserveUpload(dataDir, id).pipe(Effect.provideContext(dependencies)),
      });
    }),
  );
}
