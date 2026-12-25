import type { CATALOG_UPLOAD, PushIdentity } from "@hosti/identity";
import {
  COLLECTION_RULE,
  SLUG_RULE,
  type PushResponse,
  isValidSlug,
  readCollection,
} from "@hosti/shared";
import { Catalog } from "@hosti/catalog";
import { Effect, type Stream } from "effect";
import { Storage, type ArchiveFormat, type StorageError, type UnpackLimits } from "@hosti/storage";
import { BundlesError } from "../bundles-error/bundles-error";
import { describeSharing, shareUrl } from "../sharing/sharing";
import { catalogBundlesError, storageBundlesError } from "../bundles-error/bundles-error-mapping";
import { pruneRevisions } from "../retention/retention";

export type RevisionSource = PushIdentity | typeof CATALOG_UPLOAD | { kind: "mcp"; name: string };

export type StoreRevisionInput = {
  slug: string;
  source: Stream.Stream<Uint8Array, StorageError>;
  format?: ArchiveFormat;
  limits?: Partial<UnpackLimits>;
  title: string | null;
  collection: string | null;
  bundlesRoot: string;
  baseUrl: string;
  pushedBy: RevisionSource;
  keep?: number;
};

function validatedCollection(value: string | null): Effect.Effect<string | null, BundlesError> {
  if (value === null) return Effect.succeed(null);
  const parsed = readCollection(value);
  return parsed === undefined
    ? Effect.fail(
        new BundlesError({ code: "bad_collection", message: COLLECTION_RULE, status: 400 }),
      )
    : Effect.succeed(parsed);
}

function writerName(source: RevisionSource): string {
  return typeof source === "string" ? source : source.name;
}

export const storeRevision = Effect.fn("Bundles.storeRevision")(function* (
  input: StoreRevisionInput,
) {
  if (!isValidSlug(input.slug)) {
    return yield* new BundlesError({ code: "bad_slug", message: SLUG_RULE, status: 400 });
  }
  const collection = yield* validatedCollection(input.collection);

  const catalog = yield* Catalog;
  const storage = yield* Storage;
  const { bundle, revision } = yield* storage
    .withStagedRevision(
      {
        bundlesRoot: input.bundlesRoot,
        bundleSlug: input.slug,
        source: input.source,
        ...(input.format === undefined ? {} : { format: input.format }),
        ...(input.limits === undefined ? {} : { limits: input.limits }),
      },
      (staged) =>
        storage.revisionNumberLock.withPermit(
          Effect.uninterruptible(
            Effect.gen(function* () {
              const existing = yield* catalog.findBundle(input.slug);
              const seq = existing ? yield* catalog.nextRevisionSeq(existing.id) : 1;
              yield* staged.publish(seq);
              const bundle =
                existing ??
                (yield* catalog.createBundle({ slug: input.slug, title: input.title, collection }));
              if (existing) {
                yield* catalog.updateBundleMeta(existing.id, { title: input.title, collection });
              }
              const revision = yield* catalog.recordRevision({
                bundleId: bundle.id,
                seq,
                byteSize: staged.stats.byteSize,
                fileCount: staged.stats.fileCount,
                pushedBy: writerName(input.pushedBy),
              });
              return { bundle, revision };
            }),
          ),
        ),
    )
    .pipe(
      Effect.mapError((error) =>
        error._tag === "StorageError" ? storageBundlesError(error) : catalogBundlesError(error),
      ),
    );

  yield* pruneRevisions({
    bundleSlug: input.slug,
    bundlesRoot: input.bundlesRoot,
    ...(input.keep === undefined ? {} : { keep: input.keep }),
  }).pipe(
    Effect.tapError((error) =>
      Effect.logError(`hosti: pruning ${input.slug} failed: ${error.message}`),
    ),
    Effect.ignore,
  );

  const latest = yield* catalog.findBundle(input.slug).pipe(Effect.mapError(catalogBundlesError));
  const sharing = describeSharing(latest ?? bundle);
  return {
    bundle: input.slug,
    revision: revision.seq,
    adminUrl: `${input.baseUrl}/b/${input.slug}`,
    sharing,
    shareUrl: shareUrl(sharing, input.baseUrl),
  } satisfies PushResponse;
});

export const acceptPush = Effect.fn("Bundles.acceptPush")(function* (input: StoreRevisionInput) {
  const collection = yield* validatedCollection(input.collection);
  return yield* storeRevision({ ...input, collection });
});
