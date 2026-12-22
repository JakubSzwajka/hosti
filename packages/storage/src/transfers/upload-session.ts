import { PUSH_LIMITS } from "@hosti/shared";
import { Effect, FileSystem, Path, Stream } from "effect";
import { storageError, type StorageError } from "../storage-error/storage-error";
import {
  invalid,
  ioError,
  readTransfer,
  reserveUpload,
  validId,
  type UploadGrant,
} from "./transfer-record";
import { receiving, removeStaging, reserveStaging } from "./transfer-staging";

export type UploadRange = { start: number; end: number; total: number };
export type PreparedUpload =
  | { kind: "part" | "conflict"; received: number; total: number }
  | { kind: "archive"; grant: UploadGrant; source: Stream.Stream<Uint8Array, StorageError> };

const finalize = Effect.fn("Storage.finalizeUpload")(function* (
  dataDir: string,
  id: string,
  part: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const grant = yield* reserveUpload(dataDir, id);
  yield* Effect.addFinalizer(() => removeStaging(part));
  return {
    kind: "archive",
    grant,
    source: fs.stream(part).pipe(Stream.mapError(ioError)),
  } as const;
});

export const prepareUpload = Effect.fn("Storage.prepareUpload")(function* (
  dataDir: string,
  id: string,
  source: Stream.Stream<Uint8Array, StorageError>,
  range: UploadRange | null,
) {
  if (!validId(id)) return yield* invalid();
  yield* Effect.acquireRelease(
    Effect.suspend(() => {
      if (receiving.has(id))
        return Effect.fail(
          storageError("upload_busy", "Upload is in progress; retry this part", 409),
        );
      receiving.add(id);
      return Effect.void;
    }),
    () =>
      Effect.sync(() => {
        receiving.delete(id);
      }),
  );
  const grant = yield* readTransfer(dataDir, id, "upload");
  if (grant.input.kind !== "upload") return yield* invalid();
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.join(dataDir, "mcp-transfers");
  const part = path.join(root, `${id}.part`);
  if (yield* fs.exists(path.join(root, `${id}.used`)).pipe(Effect.mapError(ioError))) {
    return yield* storageError("transfer_consumed", "Upload already attempted", 409);
  }
  if (range === null) {
    const reserved = yield* reserveUpload(dataDir, id);
    yield* Effect.addFinalizer(() => removeStaging(part));
    return { kind: "archive", grant: reserved, source } as const;
  }
  if (range.total > grant.input.maxBytes)
    return yield* storageError("push_too_large", "Archive exceeds compressed byte limit", 413);
  const length = range.end - range.start + 1;
  if (length > PUSH_LIMITS.maxPartBytes)
    return yield* storageError("part_too_large", "Part exceeds 32 MiB", 413);
  const exists = yield* fs.exists(part).pipe(Effect.mapError(ioError));
  const received = exists ? Number((yield* fs.stat(part).pipe(Effect.mapError(ioError))).size) : 0;
  if (grant.totalBytes !== undefined && range.total !== grant.totalBytes) {
    return { kind: "conflict", received, total: grant.totalBytes } as const;
  }
  if (
    received === range.total &&
    grant.totalBytes === range.total &&
    range.end + 1 === range.total
  ) {
    return yield* finalize(dataDir, id, part);
  }
  if (range.start !== received)
    return { kind: "conflict", received, total: grant.totalBytes ?? range.total } as const;
  yield* reserveStaging(root, length);
  if (grant.totalBytes === undefined) {
    yield* fs
      .writeFileString(
        path.join(root, `${id}.json`),
        JSON.stringify({ ...grant, totalBytes: range.total }),
        { mode: 0o600 },
      )
      .pipe(Effect.mapError(ioError));
  }
  let count = 0;
  const checked = source.pipe(
    Stream.mapEffect((chunk) => {
      count += chunk.length;
      if (count > PUSH_LIMITS.maxPartBytes)
        return Effect.fail(storageError("part_too_large", "Part exceeds 32 MiB", 413));
      if (count > length)
        return Effect.fail(
          storageError("bad_range_length", "Body length does not match Content-Range", 400),
        );
      return Effect.succeed(chunk);
    }),
  );
  yield* Effect.gen(function* () {
    yield* Stream.run(checked, fs.sink(part, { flag: "a", mode: 0o600 })).pipe(
      Effect.mapError((error) => (error._tag === "StorageError" ? error : ioError())),
    );
    if (count !== length)
      return yield* storageError(
        "bad_range_length",
        "Body length does not match Content-Range",
        400,
      );
  }).pipe(
    Effect.onExit((exit) =>
      exit._tag === "Failure" ? fs.truncate(part, received).pipe(Effect.orDie) : Effect.void,
    ),
  );
  if (received + count < range.total)
    return { kind: "part", received: received + count, total: range.total } as const;
  return yield* finalize(dataDir, id, part);
});
