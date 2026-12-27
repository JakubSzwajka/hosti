import { ENTRY_FILE } from "@hosti/shared";
import { Effect, type FileSystem, type Path, type Stream } from "effect";
import type { Crypto } from "effect/Crypto";
import type { ArchiveCodec } from "../archive/archive-codec";
import { storageError, type StorageError } from "../storage-error/storage-error";
import type { ArchiveFormat, UnpackLimits, UnpackStats } from "../archive/archive-terms";
import { unpackTarball } from "../archive/unpack";
import { currentLink, revisionDir, bundleDir } from "./paths";
import { unpackZip } from "../archive/unzip";

export const ensureEntryFile = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  dir: string,
): Effect.fn.Return<void, StorageError> {
  const names = yield* fs
    .readDirectory(dir)
    .pipe(Effect.mapError((cause) => storageError("storage_io", String(cause), 500)));
  const entries = yield* Effect.forEach(names, (name) =>
    fs.stat(path.join(dir, name)).pipe(
      Effect.map((info) => ({
        name,
        isFile: info.type === "File",
        isDirectory: info.type === "Directory",
      })),
      Effect.mapError((cause) => storageError("storage_io", String(cause), 500)),
    ),
  );
  const files = entries.filter((entry) => entry.isFile);
  if (files.some((file) => file.name === ENTRY_FILE)) return;

  const htmlFiles = files.filter((file) => file.name.toLowerCase().endsWith(".html"));
  const only = htmlFiles[0];
  if (htmlFiles.length === 1 && only) {
    yield* fs
      .rename(path.join(dir, only.name), path.join(dir, ENTRY_FILE))
      .pipe(Effect.mapError((cause) => storageError("storage_io", String(cause), 500)));
    return;
  }

  const found = entries.map((entry) => (entry.isDirectory ? `${entry.name}/` : entry.name));
  const listed = found.length ? found.slice(0, 20).join(", ") : "nothing";
  return yield* storageError(
    "no_entry_file",
    htmlFiles.length > 1
      ? `No ${ENTRY_FILE} at the root and ${htmlFiles.length} HTML files to choose from: ${listed}`
      : `No ${ENTRY_FILE} at the root of the pushed tree. Found: ${listed}`,
  );
});

export type RevisionSource = {
  readonly bundlesRoot: string;
  readonly bundleSlug: string;
  readonly source: Stream.Stream<Uint8Array, StorageError>;
  readonly format?: ArchiveFormat;
  readonly limits?: Partial<UnpackLimits>;
};

export type StagedRevision = {
  readonly stats: UnpackStats;
  publish(seq: number): Effect.Effect<void, StorageError>;
};

type RevisionDependencies = {
  readonly archiveCodec: ArchiveCodec["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly crypto: Crypto;
};

export const withStagedRevision = <A, E, R>(
  { archiveCodec, fileSystem: fs, path, crypto }: RevisionDependencies,
  input: RevisionSource,
  use: (staged: StagedRevision) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | StorageError, R> =>
  Effect.gen(function* () {
    const { bundlesRoot, bundleSlug } = input;
    const id = yield* crypto.randomUUIDv4.pipe(
      Effect.mapError((cause) => storageError("storage_io", String(cause), 500)),
    );
    // Outside the bundle folder, so deleting the bundle cannot take a running push's files with it.
    const staging = path.join(bundlesRoot, `.staging-${id}`);
    const unpack = input.format === "zip" ? unpackZip : unpackTarball;
    return yield* Effect.gen(function* () {
      const stats = yield* unpack(archiveCodec, fs, path, input.source, staging, input.limits);
      yield* ensureEntryFile(fs, path, staging);
      return yield* use({
        stats,
        publish: (seq) =>
          Effect.gen(function* () {
            const dir = revisionDir(path, bundlesRoot, bundleSlug, seq);
            yield* fs.remove(dir, { recursive: true, force: true }).pipe(
              Effect.andThen(fs.makeDirectory(path.dirname(dir), { recursive: true })),
              Effect.andThen(fs.rename(staging, dir)),
              Effect.mapError((cause) => storageError("storage_io", String(cause), 500)),
            );
            yield* flipCurrent(fs, path, crypto, bundlesRoot, bundleSlug, seq).pipe(
              Effect.tapError(() =>
                removeUnpublishedRevision(fs, dir, currentLink(path, bundlesRoot, bundleSlug)),
              ),
            );
          }).pipe(Effect.uninterruptible),
      });
    }).pipe(
      Effect.ensuring(fs.remove(staging, { recursive: true, force: true }).pipe(Effect.orDie)),
    );
  });

export const writeRevision = (
  dependencies: RevisionDependencies,
  input: RevisionSource & { readonly seq: number },
): Effect.Effect<UnpackStats, StorageError> =>
  withStagedRevision(dependencies, input, (staged) =>
    staged.publish(input.seq).pipe(Effect.as(staged.stats)),
  );

function flipCurrent(
  fs: FileSystem.FileSystem,
  path: Path.Path,
  crypto: Crypto,
  bundlesRoot: string,
  bundleSlug: string,
  seq: number,
) {
  return Effect.gen(function* () {
    const link = currentLink(path, bundlesRoot, bundleSlug);
    const stagingName = `.current-${yield* crypto.randomUUIDv4.pipe(
      Effect.mapError((cause) => storageError("storage_io", String(cause), 500)),
    )}`;
    const staging = path.join(bundleDir(path, bundlesRoot, bundleSlug), stagingName);
    yield* fs.symlink(`r${seq}`, staging).pipe(
      Effect.andThen(fs.rename(staging, link)),
      Effect.mapError((cause) => storageError("storage_io", String(cause), 500)),
      Effect.tapError(() => fs.remove(staging, { force: true }).pipe(Effect.orDie)),
    );
  });
}

const removeUnpublishedRevision = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  dir: string,
  link: string,
) {
  const target = yield* fs
    .realPath(link)
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
  if (target !== null) {
    const candidate = yield* fs.realPath(dir);
    if (target === candidate) return;
  }
  yield* fs.remove(dir, { recursive: true, force: true });
}, Effect.orDie);
