import { NodeCrypto, NodeFileSystem, NodePath } from "../adapters/tests/node-platform.test-support";
import { assert, expect, it } from "@effect/vitest";
import { CATALOG_UPLOAD, IdentityCrypto } from "@hosti/identity";
import { Catalog, WriterStateStore } from "@hosti/catalog";
import { ROTATED_ALPHABET, ROTATED_LENGTH } from "@hosti/shared";
import { ArchiveCodec, Storage, StorageError } from "@hosti/storage";
import { Deferred, Effect, Fiber, FileSystem, Layer, Path, Ref, Stream } from "effect";
import {
  acceptPush,
  initialShareSlug,
  pruneRevisions,
  queueSharingWrite,
  removeBundle,
  rotateShareSlug,
  setSharing,
} from "../index";

const page = new Uint8Array([60, 104, 49, 62, 104, 105, 60, 47, 104, 49, 62]);

const testArchiveCodec = ArchiveCodec.layer({
  gunzip: (source) => source,
  inflateRaw: (source) => source,
  tarEntries: (source) =>
    Stream.unwrap(
      Stream.runFold(
        source,
        () => 0,
        (_marker, chunk) => chunk[0] ?? 0,
      ).pipe(
        Effect.map(() =>
          Stream.make({
            path: "index.html",
            kind: "file" as const,
            size: page.length,
            content: Stream.make(page),
          }),
        ),
      ),
    ),
});

const platformLayer = Layer.mergeAll(NodeCrypto.layer, NodeFileSystem.layer, NodePath.layer);

type BundleServices =
  | Catalog
  | Storage
  | IdentityCrypto
  | FileSystem.FileSystem
  | Path.Path
  | import("effect/Crypto").Crypto;

function testIdentityCrypto(randomInt: (maxExclusive: number) => number = () => 0) {
  return IdentityCrypto.layer({
    encodeBase64Url: (value) => value,
    decodeBase64Url: (value) => value,
    hmacSha256Base64Url: () => Effect.succeed(""),
    sha256Hex: () => Effect.succeed(""),
    randomBytesHex: () => Effect.succeed(""),
    randomBytesBase64Url: () => Effect.succeed(""),
    randomInt: (maxExclusive) => Effect.sync(() => randomInt(maxExclusive)),
    deriveScryptBase64Url: () => Effect.succeed(""),
    constantTimeEquals: () => Effect.succeed(false),
  });
}

function withBundleServices<A, E>(
  test: (bundlesRoot: string) => Effect.Effect<A, E, BundleServices>,
  identityCryptoLayer: Layer.Layer<IdentityCrypto> = testIdentityCrypto(),
  archiveCodecLayer: Layer.Layer<ArchiveCodec> = testArchiveCodec,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "hosti-bundles-" });
    const schemaPath = path.resolve(import.meta.dirname, "../../../catalog/schema.sql");
    const schemaSql = yield* fs.readFileString(schemaPath);
    const dataDir = path.join(tempDir, "data");
    yield* fs.makeDirectory(dataDir, { recursive: true });
    const bundlesRoot = path.join(tempDir, "bundles");
    const servicesLayer = Layer.mergeAll(
      Catalog.layer(dataDir, schemaSql).pipe(Layer.provide(WriterStateStore.memory())),
      Storage.layer,
      identityCryptoLayer,
    ).pipe(Layer.provideMerge(Layer.merge(platformLayer, archiveCodecLayer)));
    return yield* test(bundlesRoot).pipe(Effect.provide(servicesLayer));
  }).pipe(Effect.provide(platformLayer));
}

function recordStoredRevision(bundleId: number, seq: number, bundlesRoot: string) {
  return Effect.gen(function* () {
    const catalog = yield* Catalog;
    const storage = yield* Storage;
    const stats = yield* storage.writeRevision({
      bundlesRoot,
      bundleSlug: "prune-me",
      seq,
      source: Stream.make(new Uint8Array([seq])),
      format: "tar.gz",
    });
    yield* catalog.recordRevision({
      bundleId,
      seq,
      byteSize: stats.byteSize,
      fileCount: stats.fileCount,
      pushedBy: "@catalog",
    });
  });
}

it.effect("keeps the bundle slug until a share slug is rotated", () =>
  withBundleServices(() =>
    Effect.gen(function* () {
      const catalog = yield* Catalog;
      const initial = yield* initialShareSlug("rotate-me");
      const bundle = yield* catalog.createBundle({ slug: "rotate-me" });
      yield* setSharing(bundle.id, { mode: "pin", pinHash: "stored-pin-hash" });
      const fresh = yield* rotateShareSlug(bundle.id);
      const updated = yield* catalog.findBundle("rotate-me");

      expect(initial).toBe("rotate-me");
      expect(fresh).not.toBe("rotate-me");
      expect(fresh).toMatch(/^[bcdfghjkmnpqrstvwxz2-9]{12}$/);
      expect(updated?.share_slug).toBe(fresh);
      expect(updated?.share_mode).toBe("pin");
      expect(updated?.pin_hash).toBe("stored-pin-hash");
    }),
  ),
);

it.effect("mints share slugs through the identity crypto seam", () => {
  const draws: number[] = [];
  const identityCryptoLayer = testIdentityCrypto((maxExclusive) => {
    const index = draws.length;
    draws.push(maxExclusive);
    return index;
  });

  return withBundleServices(
    () =>
      Effect.gen(function* () {
        const catalog = yield* Catalog;
        yield* catalog.createBundle({ slug: "reserved-share" });
        const slug = yield* initialShareSlug("reserved-share");

        expect(slug).toBe("bcdfghjkmnpq");
        expect(draws).toEqual(
          Array.from({ length: ROTATED_LENGTH }, () => ROTATED_ALPHABET.length),
        );
      }),
    identityCryptoLayer,
  );
});

it.effect("serializes sharing writes for one bundle", () =>
  Effect.gen(function* () {
    const active = yield* Ref.make(0);
    const maximum = yield* Ref.make(0);
    const work = Effect.gen(function* () {
      const count = yield* Ref.updateAndGet(active, (value) => value + 1);
      yield* Ref.update(maximum, (value) => Math.max(value, count));
      yield* Effect.yieldNow;
      yield* Ref.update(active, (value) => value - 1);
    });

    yield* Effect.all([queueSharingWrite(9001, work), queueSharingWrite(9001, work)], {
      concurrency: "unbounded",
    });

    assert.strictEqual(yield* Ref.get(maximum), 1);
  }),
);

it.effect("prunes old revision files and rows but keeps current and newest revisions", () =>
  withBundleServices((bundlesRoot) =>
    Effect.gen(function* () {
      const catalog = yield* Catalog;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const bundle = yield* catalog.createBundle({ slug: "prune-me" });
      for (let seq = 1; seq <= 5; seq += 1) {
        yield* recordStoredRevision(bundle.id, seq, bundlesRoot);
      }

      const recordsBefore = yield* catalog.revisionRecords(bundle.id);
      const oldCurrent = recordsBefore.find((record) => record.seq === 2);
      expect(oldCurrent).toBeDefined();
      if (!oldCurrent) return;
      const database = yield* catalog.database;
      yield* Effect.sync(() =>
        database
          .prepare("UPDATE bundles SET current_revision_id = ? WHERE id = ?")
          .run(oldCurrent.id, bundle.id),
      );
      const currentLink = path.join(bundlesRoot, "prune-me", "current");
      yield* fs.remove(currentLink, { force: true });
      yield* fs.symlink("r2", currentLink);

      const pruned = yield* pruneRevisions({ bundleSlug: "prune-me", bundlesRoot, keep: 2 });
      const records = yield* catalog.revisionRecords(bundle.id);
      const revisionDirs = yield* Effect.forEach([1, 2, 3, 4, 5], (seq) =>
        fs.exists(path.join(bundlesRoot, "prune-me", `r${seq}`)),
      );

      expect(pruned.kept).toEqual([5, 4, 2]);
      expect(pruned.removed).toEqual([3, 1]);
      expect(records.map((record) => record.seq)).toEqual([5, 4, 2]);
      expect(revisionDirs).toEqual([false, true, false, true, true]);
    }),
  ),
);

it.effect("removes a bundle row and its files", () =>
  withBundleServices((bundlesRoot) =>
    Effect.gen(function* () {
      const catalog = yield* Catalog;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const bundle = yield* catalog.createBundle({ slug: "remove-me" });
      const storage = yield* Storage;
      yield* storage.writeRevision({
        bundlesRoot,
        bundleSlug: bundle.slug,
        seq: 1,
        source: Stream.make(new Uint8Array([1])),
        format: "tar.gz",
      });
      yield* catalog.recordRevision({
        bundleId: bundle.id,
        seq: 1,
        byteSize: page.length,
        fileCount: 1,
        pushedBy: "@catalog",
      });

      const removed = yield* removeBundle({ slug: bundle.slug, bundlesRoot });

      expect(removed).toBe(true);
      expect(yield* catalog.findBundle(bundle.slug)).toBeNull();
      expect(yield* fs.exists(path.join(bundlesRoot, "remove-me"))).toBe(false);
      expect(yield* removeBundle({ slug: bundle.slug, bundlesRoot })).toBe(false);
    }),
  ),
);

it.effect("accepts a push, records its revision and builds the response", () =>
  withBundleServices((bundlesRoot) =>
    Effect.gen(function* () {
      const catalog = yield* Catalog;
      const response = yield* acceptPush({
        slug: "pushed-bundle",
        source: Stream.make(new Uint8Array([1])),
        format: "tar.gz",
        title: "Pushed bundle",
        collection: "reports",
        bundlesRoot,
        baseUrl: "http://localhost:3000",
        pushedBy: CATALOG_UPLOAD,
      });
      const bundle = yield* catalog.findBundle("pushed-bundle");
      const revisions = bundle ? yield* catalog.listRevisions(bundle.id) : [];

      expect(response).toEqual({
        bundle: "pushed-bundle",
        revision: 1,
        adminUrl: "http://localhost:3000/b/pushed-bundle",
        sharing: { mode: "private", shareSlug: "pushed-bundle", hasPin: false },
        shareUrl: null,
      });
      expect(bundle?.collection).toBe("reports");
      expect(revisions).toMatchObject([{ seq: 1, current: true, pushedBy: "@catalog" }]);
    }),
  ),
);

it.live("gives two simultaneous pushes to one bundle their own revisions", () =>
  withBundleServices((bundlesRoot) =>
    Effect.gen(function* () {
      const catalog = yield* Catalog;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const push = (delay: number) =>
        acceptPush({
          slug: "race-me",
          source: Stream.fromEffect(Effect.sleep(delay).pipe(Effect.as(new Uint8Array([1])))),
          format: "tar.gz",
          title: null,
          collection: null,
          bundlesRoot,
          baseUrl: "http://localhost:3000",
          pushedBy: CATALOG_UPLOAD,
        });
      const responses = yield* Effect.all([push(60), push(20)], { concurrency: "unbounded" });
      const bundle = yield* catalog.findBundle("race-me");
      const revisions = bundle ? yield* catalog.revisionRecords(bundle.id) : [];

      expect(responses.map((response) => response.revision).toSorted()).toEqual([1, 2]);
      expect(revisions.map((revision) => revision.seq)).toEqual([2, 1]);
      for (const seq of [1, 2]) {
        expect(yield* fs.exists(path.join(bundlesRoot, "race-me", `r${seq}`, "index.html"))).toBe(
          true,
        );
      }
      expect(yield* fs.readLink(path.join(bundlesRoot, "race-me", "current"))).toBe("r2");
    }),
  ),
);

it.live("keeps a good push when a simultaneous push to the same bundle fails", () =>
  withBundleServices((bundlesRoot) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const input = {
        slug: "race-bad",
        format: "tar.gz" as const,
        title: null,
        collection: null,
        bundlesRoot,
        baseUrl: "http://localhost:3000",
        pushedBy: CATALOG_UPLOAD as typeof CATALOG_UPLOAD,
      };
      const good = acceptPush({
        ...input,
        source: Stream.fromEffect(Effect.sleep(20).pipe(Effect.as(new Uint8Array([1])))),
      });
      const bad = acceptPush({
        ...input,
        source: Stream.fromEffect(
          Effect.sleep(60).pipe(
            Effect.andThen(
              Effect.fail(new StorageError({ code: "bad_archive", message: "bad", status: 400 })),
            ),
          ),
        ),
      }).pipe(Effect.flip);
      yield* Effect.all([good, bad], { concurrency: "unbounded" });

      expect(yield* fs.exists(path.join(bundlesRoot, "race-bad", "current", "index.html"))).toBe(
        true,
      );
    }),
  ),
);

it.live("lets a push finish while another push to the same bundle never ends", () =>
  withBundleServices((bundlesRoot) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const push = (source: Stream.Stream<Uint8Array>) =>
        acceptPush({
          slug: "stalled",
          source,
          format: "tar.gz",
          title: null,
          collection: null,
          bundlesRoot,
          baseUrl: "http://localhost:3000",
          pushedBy: CATALOG_UPLOAD,
        });
      const stalled = yield* Effect.forkChild(push(Stream.never));
      yield* Effect.sleep(20);
      const response = yield* push(Stream.make(new Uint8Array([1]))).pipe(Effect.timeout(2000));
      yield* Fiber.interrupt(stalled);

      expect(response.revision).toBe(1);
      const left = yield* fs.readDirectory(path.join(bundlesRoot, "stalled"));
      expect(left.toSorted()).toEqual(["current", "r1"]);
    }),
  ),
);

it.live("publishes every file of a push when its bundle is deleted while it unpacks", () =>
  Effect.gen(function* () {
    const halfUnpacked = yield* Deferred.make<void>();
    const deleted = yield* Deferred.make<void>();
    const file = (path: string) => ({
      path,
      kind: "file" as const,
      size: page.length,
      content: Stream.make(page),
    });
    const pausingCodec = ArchiveCodec.layer({
      gunzip: (source) => source,
      inflateRaw: (source) => source,
      tarEntries: () =>
        Stream.concat(
          Stream.make(file("assets/a.css")),
          Stream.fromEffect(
            Deferred.succeed(halfUnpacked, undefined).pipe(
              Effect.andThen(Deferred.await(deleted)),
              Effect.as(file("index.html")),
            ),
          ),
        ),
    });

    yield* withBundleServices(
      (bundlesRoot) =>
        Effect.gen(function* () {
          const catalog = yield* Catalog;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* catalog.createBundle({ slug: "deleted-midway" });
          const push = yield* Effect.forkChild(
            acceptPush({
              slug: "deleted-midway",
              source: Stream.make(new Uint8Array([1])),
              format: "tar.gz",
              title: null,
              collection: null,
              bundlesRoot,
              baseUrl: "http://localhost:3000",
              pushedBy: CATALOG_UPLOAD,
            }),
          );
          yield* Deferred.await(halfUnpacked);
          expect(yield* removeBundle({ slug: "deleted-midway", bundlesRoot })).toBe(true);
          yield* Deferred.succeed(deleted, undefined);
          const response = yield* Fiber.join(push);

          expect(response.revision).toBe(1);
          const current = path.join(bundlesRoot, "deleted-midway", "current");
          expect(yield* fs.exists(path.join(current, "index.html"))).toBe(true);
          expect(yield* fs.exists(path.join(current, "assets", "a.css"))).toBe(true);
          expect(yield* fs.readDirectory(bundlesRoot)).toEqual(["deleted-midway"]);
        }),
      testIdentityCrypto(),
      pausingCodec,
    );
  }),
);

it.live("waits for a publishing push before it removes a bundle", () =>
  withBundleServices((bundlesRoot) =>
    Effect.gen(function* () {
      const catalog = yield* Catalog;
      const storage = yield* Storage;
      yield* catalog.createBundle({ slug: "remove-later" });
      const removal = yield* storage.revisionNumberLock.withPermit(
        Effect.gen(function* () {
          const waiting = yield* Effect.forkChild(
            removeBundle({ slug: "remove-later", bundlesRoot }),
          );
          yield* Effect.sleep(50);
          expect(yield* catalog.findBundle("remove-later")).not.toBeNull();
          return waiting;
        }),
      );

      expect(yield* Fiber.join(removal)).toBe(true);
      expect(yield* catalog.findBundle("remove-later")).toBeNull();
    }),
  ),
);
