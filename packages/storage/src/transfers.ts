import {
  Clock,
  Context,
  Effect,
  FileSystem,
  Layer,
  Path,
  Schema,
  Semaphore,
  type Scope,
  Stream,
} from "effect";
import * as Crypto from "effect/Crypto";
import { PUSH_LIMITS, isValidSlug, readCollection } from "@hosti/shared";
import { storageError, type StorageError } from "./storage-error";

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
const TransferInput = Schema.Union([UploadTransfer, DownloadTransfer]);
const Transfer = Schema.Struct({
  id: Schema.NonEmptyString,
  expiresAt: Schema.Finite,
  input: TransferInput,
  totalBytes: Schema.optional(Schema.Int),
});
export type TransferInput = typeof TransferInput.Type;
export type Transfer = typeof Transfer.Type;
export const TRANSFER_TTL_MS = 600_000;
export const MAX_TRANSFERS = 256;

const invalid = () => storageError("invalid_transfer", "Transfer unavailable", 404);
const ioError = () => storageError("transfer_io", "Cannot store transfer state", 500);
const allocation = Semaphore.makeUnsafe(1);
const receiving = new Set<string>();
const busy = () => storageError("transfer_limit", "Transfer capacity reached. Retry later", 429);
const validId = (id: string) => /^[a-f0-9-]{36}$/.test(id);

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
  ) {
    return yield* storageError("bad_metadata", "Invalid transfer metadata", 400);
  }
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
      const names = yield* fs.readDirectory(root).pipe(Effect.mapError(ioError));
      const grants = names.filter((name) => name.endsWith(".json") && validId(name.slice(0, -5)));
      const active = yield* Effect.forEach(
        grants,
        (name) =>
          Effect.gen(function* () {
            const file = path.join(root, name);
            const existing = yield* fs
              .readFileString(file)
              .pipe(
                Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Transfer))),
                Effect.option,
              );
            if (
              receiving.has(name.slice(0, -5)) ||
              (existing._tag === "Some" && existing.value.expiresAt > now)
            ) {
              return true;
            } else {
              yield* fs.remove(file, { force: true }).pipe(Effect.mapError(ioError));
              for (const suffix of [".used", ".part"]) {
                yield* fs
                  .remove(path.join(root, `${name.slice(0, -5)}${suffix}`), { force: true })
                  .pipe(Effect.mapError(ioError));
              }
            }
            return false;
          }),
        { concurrency: 16 },
      );
      if (active.filter(Boolean).length >= MAX_TRANSFERS) return yield* busy();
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

const readTransfer = Effect.fn("Storage.readTransfer")(function* (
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
  if (grant.id !== id || grant.input.kind !== kind || grant.expiresAt <= now) {
    return yield* invalid();
  }
  return grant;
});

const reserveUpload = Effect.fn("Storage.reserveUpload")(function* (dataDir: string, id: string) {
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

export type UploadRange = { start: number; end: number; total: number };
type UploadGrant = Transfer & { input: typeof UploadTransfer.Type };
type PreparedUpload =
  | { kind: "part" | "conflict"; received: number; total: number }
  | { kind: "archive"; grant: UploadGrant; source: Stream.Stream<Uint8Array, StorageError> };

const prepareUpload = Effect.fn("Storage.prepareUpload")(function* (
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
    yield* Effect.addFinalizer(() => fs.remove(part, { force: true }).pipe(Effect.orDie));
    return { kind: "archive", grant: reserved, source } as const;
  }
  if (range.total > grant.input.maxBytes) {
    return yield* storageError("push_too_large", "Archive exceeds compressed byte limit", 413);
  }
  const length = range.end - range.start + 1;
  if (length > PUSH_LIMITS.maxPartBytes) {
    return yield* storageError("part_too_large", "Part exceeds 64 MiB", 413);
  }
  const exists = yield* fs.exists(part).pipe(Effect.mapError(ioError));
  const received = exists ? Number((yield* fs.stat(part).pipe(Effect.mapError(ioError))).size) : 0;
  if (
    range.start !== received ||
    (grant.totalBytes !== undefined && range.total !== grant.totalBytes)
  ) {
    return { kind: "conflict", received, total: grant.totalBytes ?? range.total } as const;
  }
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
        return Effect.fail(storageError("part_too_large", "Part exceeds 64 MiB", 413));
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
  const reserved = yield* reserveUpload(dataDir, id);
  yield* Effect.addFinalizer(() => fs.remove(part, { force: true }).pipe(Effect.orDie));
  return {
    kind: "archive",
    grant: reserved,
    source: fs.stream(part).pipe(Stream.mapError(ioError)),
  } as const;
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
    reserveUpload(
      dataDir: string,
      id: string,
    ): Effect.Effect<Transfer & { input: typeof UploadTransfer.Type }, StorageError>;
  }
>()("@hosti/storage/Transfers") {
  static readonly layer = Layer.effect(
    Transfers,
    Effect.gen(function* () {
      const dependencies = (yield* Effect.context<
        FileSystem.FileSystem | Path.Path | Crypto.Crypto
      >()).pipe(Context.pick(FileSystem.FileSystem, Path.Path, Crypto.Crypto));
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
