import { ArchiveCodec, Storage } from "@hosti/storage";
import { Cause, Deferred, Effect, Fiber, FileSystem, Layer, Stream } from "effect";
import { TestClock } from "effect/testing";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { call, dataDir, publish } from "./mcp-fixture";
import { part, staged } from "./mcp-chunk-fixture";
import { makeTar } from "./test-fixtures";
import { runUseCase } from "@/server/runtime";
import { receiveMcpUpload } from "@/use-cases/receive-mcp-upload";

it("interrupts final disk unpack at 120 seconds and awaits cleanup before returning", async () => {
  const grant = await call("push", { slug: "deadline" });
  const bytes = makeTar([{ name: "index.html", content: "<h1>timeout</h1>" }]);
  const id = new URL(grant.url).pathname.split("/").pop() ?? "";
  let closed = false;
  const outcome = await runUseCase(
    Effect.gen(function* () {
      const codec = yield* ArchiveCodec;
      const entered = yield* Deferred.make<void>();
      const stalled = Storage.layer.pipe(
        Layer.provide(
          Layer.succeed(ArchiveCodec, {
            ...codec,
            tarEntries: () =>
              codec
                .tarEntries(
                  Stream.unwrap(Deferred.succeed(entered, undefined).pipe(Effect.as(Stream.never))),
                )
                .pipe(
                  Stream.ensuring(
                    Effect.sync(() => {
                      closed = true;
                    }),
                  ),
                ),
          }),
        ),
      );
      const operation = receiveMcpUpload({
        dataDir,
        id,
        source: Stream.succeed(bytes),
        range: { start: 0, end: bytes.length - 1, total: bytes.length },
        bodyPresent: true,
        contentLength: null,
        bundlesRoot: path.join(dataDir, "bundles"),
        baseUrl: "http://localhost:3000",
        keep: 2,
      }).pipe(Effect.provide(Layer.fresh(stalled)), Effect.flip);
      const fiber = yield* Effect.forkChild(operation);
      yield* Deferred.await(entered);
      yield* TestClock.adjust(120_000);
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestClock.layer())),
  );
  expect(outcome.ok).toBe(true);
  if (!outcome.ok) throw new Error("Deadline result missing");
  expect(outcome.value).toMatchObject({ code: "upload_timeout", status: 408 });
  expect(closed).toBe(true);
  expect(await fs.stat(staged(grant.url)).catch(() => null)).toBeNull();
  expect(
    await fs.stat(path.join(dataDir, "bundles", "deadline", "r1")).catch(() => null),
  ).toBeNull();
  expect((await call("get_bundle", { slug: "deadline" })).error).toBe("not_found");
  const replay = await part(grant.url, bytes, 0, bytes.length);
  expect(replay.status).toBe(409);
  expect((await replay.json()).error).toBe("transfer_consumed");
});

it("keeps current intact and commits the catalog when the deadline fires after rename", async () => {
  const slug = "promotion-boundary";
  await publish(slug);
  const grant = await call("push", { slug });
  const html = "<h1>promoted despite cancellation</h1>";
  const bytes = makeTar([{ name: "index.html", content: html }]);
  const id = new URL(grant.url).pathname.split("/").pop() ?? "";
  const current = path.join(dataDir, "bundles", slug, "current");
  const outcome = await runUseCase(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const renamed = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const pausedFileSystem = FileSystem.FileSystem.of({
        ...fileSystem,
        rename: (from, to) =>
          fileSystem
            .rename(from, to)
            .pipe(
              Effect.andThen(
                to === current
                  ? Deferred.succeed(renamed, undefined).pipe(
                      Effect.andThen(Deferred.await(resume)),
                    )
                  : Effect.void,
              ),
            ),
      });
      const storage = Storage.layer.pipe(
        Layer.provide(Layer.succeed(FileSystem.FileSystem, pausedFileSystem)),
      );
      const operation = receiveMcpUpload({
        dataDir,
        id,
        source: Stream.succeed(bytes),
        range: { start: 0, end: bytes.length - 1, total: bytes.length },
        bodyPresent: true,
        contentLength: null,
        bundlesRoot: path.join(dataDir, "bundles"),
        baseUrl: "http://localhost:3000",
        keep: 2,
      }).pipe(Effect.provide(Layer.fresh(storage)), Effect.exit);
      const fiber = yield* Effect.forkChild(operation);
      yield* Deferred.await(renamed);
      yield* TestClock.adjust(120_000);
      yield* Deferred.succeed(resume, undefined);
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestClock.layer())),
  );
  expect(outcome.ok).toBe(true);
  if (!outcome.ok || outcome.value._tag !== "Failure") throw new Error("Deadline did not win");
  expect(Cause.squash(outcome.value.cause)).toMatchObject({ code: "upload_timeout", status: 408 });
  expect(await fs.realpath(current).catch(() => null)).toBe(
    path.join(dataDir, "bundles", slug, "r2"),
  );
  expect(await fs.readFile(path.join(current, "index.html"), "utf8").catch(() => null)).toBe(html);
  const shown = await call("get_bundle", { slug });
  expect(shown.revisions[0].seq).toBe(2);
  expect(shown.revisions).toHaveLength(2);
  expect((await fs.stat(path.join(dataDir, "bundles", slug, "r1"))).isDirectory()).toBe(true);
  expect(await fs.stat(staged(grant.url)).catch(() => null)).toBeNull();
});
