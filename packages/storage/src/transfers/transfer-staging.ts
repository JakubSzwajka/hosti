import { PUSH_LIMITS } from "@hosti/shared";
import { Effect, FileSystem, Path, Schema, Semaphore } from "effect";
import { StagingSpace } from "./staging-space";
import { storageError } from "../storage-error/storage-error";
import { Transfer, ioError, validId } from "./transfer-record";

export const allocation = Semaphore.makeUnsafe(1);
export const receiving = new Set<string>();
export const removeStaging = Effect.fn("Storage.removeStaging")(function* (part: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* allocation.withPermit(fs.remove(part, { force: true }).pipe(Effect.orDie));
});
const reserved = new Map<symbol, { root: string; bytes: number }>();

export const reserveStaging = Effect.fn("Storage.reserveStaging")(function* (
  root: string,
  bytes: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const space = yield* StagingSpace;
  yield* Effect.acquireRelease(
    allocation.withPermit(
      Effect.gen(function* () {
        const names = yield* fs.readDirectory(root).pipe(Effect.mapError(ioError));
        let occupied = 0n;
        for (const name of names.filter((name) => name.endsWith(".part"))) {
          occupied += (yield* fs.stat(path.join(root, name)).pipe(Effect.mapError(ioError))).size;
        }
        let pending = bytes;
        for (const reservation of reserved.values()) {
          if (reservation.root === root) pending += reservation.bytes;
        }
        if (occupied + BigInt(pending) > BigInt(PUSH_LIMITS.maxStagingBytes)) {
          return yield* storageError(
            "staging_full",
            "Upload staging would exceed the 1 GiB total limit; finish another upload or sweep expired grants",
            507,
          );
        }
        const available = yield* space.availableBytes(root);
        if (available - BigInt(pending) < BigInt(PUSH_LIMITS.minFreeDiskBytes)) {
          return yield* storageError(
            "staging_space",
            "Upload staging must leave at least 2 GiB free on the data filesystem",
            507,
          );
        }
        const key = Symbol(root);
        reserved.set(key, { root, bytes });
        return key;
      }),
    ),
    (key) =>
      allocation.withPermit(
        Effect.sync(() => {
          reserved.delete(key);
        }),
      ),
  );
});

export const sweepTransfers = Effect.fn("Storage.sweepTransfers")(function* (
  root: string,
  now: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const names = yield* fs.readDirectory(root).pipe(Effect.mapError(ioError));
  let active = 0;
  for (const name of names.filter((name) => name.endsWith(".json") && validId(name.slice(0, -5)))) {
    const id = name.slice(0, -5);
    if (receiving.has(id)) {
      active++;
      continue;
    }
    const file = path.join(root, name);
    const existing = yield* fs
      .readFileString(file)
      .pipe(Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Transfer))), Effect.option);
    if (existing._tag === "Some" && existing.value.expiresAt > now) {
      active++;
      continue;
    }
    for (const suffix of [".part", ".used", ".json"]) {
      yield* fs
        .remove(path.join(root, `${id}${suffix}`), { force: true })
        .pipe(Effect.mapError(ioError));
    }
  }
  for (const name of names.filter((name) => name.endsWith(".part") || name.endsWith(".used"))) {
    const id = name.slice(0, -5);
    if (!validId(id) || receiving.has(id)) continue;
    if (!(yield* fs.exists(path.join(root, `${id}.json`)).pipe(Effect.mapError(ioError)))) {
      yield* fs.remove(path.join(root, name), { force: true }).pipe(Effect.mapError(ioError));
    }
  }
  return active;
});
