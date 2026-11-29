import { acceptPush } from "@hosti/bundles";
import { Transfers, StorageError, type UploadRange } from "@hosti/storage";
import { Effect, type Stream } from "effect";

export const receiveMcpUpload = Effect.fn("receiveMcpUpload")(function* (input: {
  dataDir: string;
  id: string;
  source: Stream.Stream<Uint8Array, StorageError>;
  range: UploadRange | null;
  bodyPresent: boolean;
  contentLength: string | null;
  bundlesRoot: string;
  baseUrl: string;
  keep: number;
}) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const transfers = yield* Transfers;
      const prepared = yield* transfers.prepareUpload(
        input.dataDir,
        input.id,
        input.source,
        input.range,
      );
      if (prepared.kind !== "archive") return prepared;
      const { grant, source } = prepared;
      if (input.range === null) {
        if (!input.bodyPresent)
          return yield* new StorageError({
            code: "empty_body",
            message: "Archive required",
            status: 400,
          });
        const length = input.contentLength;
        if (length && (!/^\d+$/.test(length) || Number(length) > grant.input.maxBytes)) {
          return yield* new StorageError({
            code: "too_large",
            message: "Archive exceeds compressed byte limit",
            status: 413,
          });
        }
      }
      const result = yield* acceptPush({
        slug: grant.input.slug,
        title: grant.input.title,
        collection: grant.input.collection,
        pushedBy: { kind: "mcp", name: `mcp:${grant.input.clientName}` },
        source,
        bundlesRoot: input.bundlesRoot,
        baseUrl: input.baseUrl,
        limits: { maxCompressedBytes: grant.input.maxBytes },
        keep: input.keep,
      });
      return { kind: "pushed", result } as const;
    }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: 120_000,
      orElse: () =>
        Effect.fail(
          new StorageError({
            code: "upload_timeout",
            message: "Upload exceeded the 120 second receive and unpack deadline",
            status: 408,
          }),
        ),
    }),
  );
});
