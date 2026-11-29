import { Storage } from "@hosti/storage";
import { Cause, Effect, FileSystem, Layer, PlatformError, Stream } from "effect";
import * as Crypto from "effect/Crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { call, dataDir, publish } from "./mcp-fixture";
import { staged } from "./mcp-chunk-fixture";
import { makeTar } from "./test-fixtures";
import { runUseCase } from "@/server/runtime";
import { receiveMcpUpload } from "@/use-cases/receive-mcp-upload";

it.each(["uuid", "symlink", "created-symlink", "rename", "renamed"] as const)(
  "cleans only unpublished revision data after a %s failure",
  async (phase) => {
    const slug = `failed-${phase}`;
    await publish(slug);
    const grant = await call("push", { slug });
    const bytes = makeTar([{ name: "index.html", content: "<h1>new revision</h1>" }]);
    const root = path.join(dataDir, "bundles", slug);
    const current = path.join(root, "current");
    const outcome = await runUseCase(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const crypto = yield* Crypto.Crypto;
        const denied = (method: string, target: string, module = "FileSystem") =>
          Effect.fail(
            new PlatformError.PlatformError(
              new PlatformError.SystemError({
                _tag: "PermissionDenied",
                module,
                method,
                pathOrDescriptor: target,
              }),
            ),
          );
        const failing = FileSystem.FileSystem.of({
          ...fileSystem,
          symlink: (from, to) =>
            phase === "symlink"
              ? denied("symlink", to)
              : fileSystem
                  .symlink(from, to)
                  .pipe(
                    Effect.andThen(
                      phase === "created-symlink" ? denied("symlink", to) : Effect.void,
                    ),
                  ),
          rename: (from, to) =>
            to !== current
              ? fileSystem.rename(from, to)
              : phase === "rename"
                ? denied("rename", to)
                : fileSystem
                    .rename(from, to)
                    .pipe(Effect.andThen(phase === "renamed" ? denied("rename", to) : Effect.void)),
        });
        const storage = Storage.layer.pipe(
          Layer.provide(
            Layer.merge(
              Layer.succeed(FileSystem.FileSystem, failing),
              Layer.succeed(Crypto.Crypto, {
                ...crypto,
                randomUUIDv4:
                  phase === "uuid" ? denied("randomUUIDv4", root, "Crypto") : crypto.randomUUIDv4,
              }),
            ),
          ),
        );
        return yield* receiveMcpUpload({
          dataDir,
          id: new URL(grant.url).pathname.split("/").pop() ?? "",
          source: Stream.succeed(bytes),
          range: { start: 0, end: bytes.length - 1, total: bytes.length },
          bodyPresent: true,
          contentLength: null,
          bundlesRoot: path.join(dataDir, "bundles"),
          baseUrl: "http://localhost:3000",
          keep: 2,
        }).pipe(Effect.provide(Layer.fresh(storage)), Effect.exit);
      }),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok || outcome.value._tag !== "Failure") throw new Error("Missing I/O failure");
    expect(Cause.squash(outcome.value.cause)).toMatchObject({ code: "storage_io", status: 500 });
    expect((await fs.readdir(root)).filter((name) => name.startsWith(".current-"))).toEqual([]);
    expect(await fs.realpath(current)).toBe(path.join(root, phase === "renamed" ? "r2" : "r1"));
    expect(await fs.readFile(path.join(root, "r1", "index.html"), "utf8")).toBeTruthy();
    if (phase === "renamed") {
      expect(await fs.readFile(path.join(current, "index.html"), "utf8")).toBe(
        "<h1>new revision</h1>",
      );
    } else {
      expect(await fs.stat(path.join(root, "r2")).catch(() => null)).toBeNull();
    }
    const shown = await call("get_bundle", { slug });
    expect(shown.revisions[0].seq).toBe(1);
    expect(shown.revisions).toHaveLength(1);
    expect(await fs.stat(staged(grant.url)).catch(() => null)).toBeNull();
  },
);
