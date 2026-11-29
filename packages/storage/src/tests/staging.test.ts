import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { expect, it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Path, PlatformError, Stream } from "effect";
import { StagingSpace, StorageError, Transfers, type TransferInput } from "../index";

const input: TransferInput = {
  kind: "upload",
  subject: "owner",
  clientId: "client",
  clientName: "Test",
  slug: "staging",
  title: null,
  collection: null,
  maxBytes: 100,
};
const platform = Layer.mergeAll(NodeCrypto.layer, NodeFileSystem.layer, NodePath.layer);

it.effect("refuses a part before reading when it would leave less than 2 GiB free", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const transfers = yield* Transfers;
    const grant = yield* transfers.issue(root, input);
    let read = false;
    const body = Stream.fromEffect(
      Effect.sync(() => {
        read = true;
        return new Uint8Array([1]);
      }),
    );
    const error = yield* Effect.scoped(
      transfers.prepareUpload(root, grant.id, body, { start: 0, end: 0, total: 2 }),
    ).pipe(Effect.flip);
    expect(error.status).toBe(507);
    expect(error.code).toBe("staging_space");
    expect(error.message).toContain("2 GiB");
    expect(read).toBe(false);
    expect(yield* fs.exists(path.join(root, "mcp-transfers", `${grant.id}.part`))).toBe(false);
  }).pipe(
    Effect.provide(
      Transfers.layer.pipe(
        Layer.provideMerge(platform),
        Layer.provide(
          Layer.succeed(StagingSpace, {
            availableBytes: () => Effect.succeed(2n * 1024n ** 3n),
          }),
        ),
      ),
    ),
  ),
);

it.effect("fails closed if filesystem free space cannot be read", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    const transfers = yield* Transfers;
    const grant = yield* transfers.issue(root, input);
    const error = yield* Effect.scoped(
      transfers.prepareUpload(root, grant.id, Stream.succeed(new Uint8Array([1])), {
        start: 0,
        end: 0,
        total: 2,
      }),
    ).pipe(Effect.flip);
    expect(error.code).toBe("staging_space");
    expect(error.status).toBe(507);
  }).pipe(
    Effect.provide(
      Transfers.layer.pipe(
        Layer.provideMerge(platform),
        Layer.provide(
          Layer.succeed(StagingSpace, {
            availableBytes: () =>
              Effect.fail(
                new StorageError({
                  code: "staging_space",
                  message: "statfs unavailable",
                  status: 507,
                }),
              ),
          }),
        ),
      ),
    ),
  ),
);

it.effect("keeps metadata if expired staging cannot be removed, then reconciles on retry", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const transfers = yield* Transfers;
    const grant = yield* transfers.issue(root, input);
    const record = path.join(root, "mcp-transfers", `${grant.id}.json`);
    const part = record.replace(/\.json$/, ".part");
    yield* fs.writeFileString(record, JSON.stringify({ ...grant, expiresAt: 0 }));
    yield* fs.writeFileString(part, "remaining");
    const obstructed = FileSystem.FileSystem.of({
      ...fs,
      remove: (file, options) =>
        file === part
          ? Effect.fail(
              new PlatformError.PlatformError(
                new PlatformError.SystemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "remove",
                  pathOrDescriptor: file,
                }),
              ),
            )
          : fs.remove(file, options),
    });
    const failed = yield* Effect.gen(function* () {
      const isolated = yield* Transfers;
      return yield* isolated.issue(root, input).pipe(Effect.flip);
    }).pipe(
      Effect.provide(Layer.fresh(Transfers.layer)),
      Effect.provideService(FileSystem.FileSystem, obstructed),
    );
    expect(failed.status).toBe(500);
    expect(yield* fs.exists(record)).toBe(true);
    expect(yield* fs.exists(part)).toBe(true);
    yield* transfers.issue(root, input);
    expect(yield* fs.exists(part)).toBe(false);
    expect(yield* fs.exists(record)).toBe(false);
  }).pipe(
    Effect.provide(
      Transfers.layer.pipe(
        Layer.provideMerge(platform),
        Layer.provideMerge(
          Layer.succeed(StagingSpace, {
            availableBytes: () => Effect.succeed(20n * 1024n ** 3n),
          }),
        ),
      ),
    ),
  ),
);
