import { PUSH_LIMITS } from "@hosti/shared";
import { Effect, type FileSystem, type Path, Stream } from "effect";
import type { ArchiveCodec } from "./archive-codec";
import { storageError, type StorageError } from "../storage-error/storage-error";
import type { ArchiveEntry, UnpackLimits, UnpackStats } from "./archive-terms";
import { limitCompressedBytes } from "./archive-stream";
import { makeRevisionSink } from "./revision-sink";

export const unpackTarball = Effect.fnUntraced(function* (
  codec: ArchiveCodec["Service"],
  fs: FileSystem.FileSystem,
  path: Path.Path,
  source: Stream.Stream<Uint8Array, StorageError>,
  destDir: string,
  overrides: Partial<UnpackLimits> = {},
): Effect.fn.Return<UnpackStats, StorageError> {
  const sink = makeRevisionSink(fs, path, destDir, overrides);
  yield* fs
    .makeDirectory(destDir, { recursive: true })
    .pipe(Effect.mapError((cause) => storageError("storage_io", String(cause), 500)));

  const compressed = limitCompressedBytes(source, sink.maxCompressedBytes);
  let unpacked = 0;
  const prefix: number[] = [];
  const decoded = codec.gunzip(compressed).pipe(
    Stream.mapEffect((chunk) => {
      unpacked += chunk.length;
      for (let i = 0; i < chunk.length && prefix.length < 2; i++) prefix.push(chunk[i] ?? 0);
      if (prefix[0] === 0x1f && prefix[1] === 0x8b) {
        return Effect.fail(
          storageError("nested_compression", "Nested gzip archives are not supported", 400),
        );
      }
      return unpacked > (overrides.maxUnpackedBytes ?? PUSH_LIMITS.maxUnpackedBytes)
        ? Effect.fail(
            storageError("unpacked_too_large", "Archive exceeds unpacked byte limit", 413),
          )
        : Effect.succeed(chunk);
    }),
  );
  const entries = codec.tarEntries(decoded);
  yield* Stream.runForEach(entries, (entry: ArchiveEntry) => consumeEntry(sink, entry));
  return yield* sink.finish();
});

function consumeEntry(sink: ReturnType<typeof makeRevisionSink>, entry: ArchiveEntry) {
  if (entry.kind === "directory") {
    return sink.directory(entry.path).pipe(Effect.andThen(Stream.runDrain(entry.content)));
  }
  if (entry.kind !== "file") return sink.refuse(entry.path, entry.kind);
  return sink
    .file(entry.path, entry.size, entry.content)
    .pipe(
      Effect.flatMap((written) =>
        written === null ? Stream.runDrain(entry.content) : Effect.void,
      ),
    );
}
