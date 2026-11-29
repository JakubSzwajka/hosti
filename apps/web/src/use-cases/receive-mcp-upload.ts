import { acceptPush } from "@hosti/bundles";
import { Transfers, type StorageError, type UploadRange } from "@hosti/storage";
import { Effect, type Stream } from "effect";

export const receiveMcpUpload = Effect.fn("receiveMcpUpload")(function* (input: {
  dataDir: string;
  id: string;
  source: Stream.Stream<Uint8Array, StorageError>;
  range: UploadRange | null;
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
  );
});
