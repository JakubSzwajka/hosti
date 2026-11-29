import { statfs } from "node:fs/promises";
import { Effect, Layer } from "effect";
import { StagingSpace, StorageError } from "@hosti/storage";

export const NodeStagingSpace = Layer.succeed(StagingSpace, {
  availableBytes: (directory) =>
    Effect.tryPromise({
      try: async () => {
        const info = await statfs(directory, { bigint: true });
        return info.bavail * info.bsize;
      },
      catch: () =>
        new StorageError({
          code: "staging_space",
          message: "Cannot check free space on the upload filesystem",
          status: 507,
        }),
    }),
});
