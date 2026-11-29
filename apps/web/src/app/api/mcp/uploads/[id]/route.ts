import { Readable } from "node:stream";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import { PUSH_LIMITS } from "@hosti/shared";
import type { UploadRange } from "@hosti/storage";
import { archiveSource } from "@/app/_http/archive";
import {
  admittedTransfer,
  verifyTransferRequest,
  transferFailure,
} from "@/app/_http/mcp-capability";
import { runAppUseCase } from "@/app/_http/run-use-case";
import { bundlesDir, dataDir, keepRevisions, publicBaseUrl } from "@/server/config";
import { jsonResponse } from "@/server/api-responses";
import { PushError } from "@/server/errors";
import { readMcpTransfer } from "@/use-cases/read-mcp-transfer";
import { receiveMcpUpload } from "@/use-cases/receive-mcp-upload";
import { writerRoute } from "@/app/_http/writer-route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type Context = { params: Promise<{ id: string }> };

async function put(request: Request, context: Context): Promise<Response> {
  let source: Readable | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { id } = await context.params;
    if (!verifyTransferRequest(request, "upload", id))
      throw new PushError("not_found", "Transfer unavailable", 404);
    const grant = await runAppUseCase(readMcpTransfer(dataDir(), id, "upload"));
    if (!admittedTransfer(grant.input.subject) || grant.input.kind !== "upload")
      throw new PushError("forbidden", "Transfer unavailable", 403);
    if (!request.body) throw new PushError("empty_body", "Archive required", 400);
    const range = contentRange(request.headers.get("content-range"));
    const length = request.headers.get("content-length");
    if (length && (!/^\d+$/.test(length) || Number(length) > grant.input.maxBytes)) {
      throw new PushError("too_large", "Archive exceeds compressed byte limit", 413);
    }
    if (range && length && Number(length) > PUSH_LIMITS.maxPartBytes) {
      throw new PushError("part_too_large", "Part exceeds 64 MiB", 413);
    }
    source = Readable.from(request.body as unknown as NodeWebReadableStream<Uint8Array>, {
      objectMode: false,
    });
    const activeSource = source;
    timer = setTimeout(() => activeSource.destroy(new Error("Upload timed out")), 120_000);
    const result = await runAppUseCase(
      receiveMcpUpload({
        dataDir: dataDir(),
        id,
        source: archiveSource(source, "bad_tarball", "Cannot read archive"),
        range,
        bundlesRoot: bundlesDir(),
        baseUrl: publicBaseUrl(request),
        keep: keepRevisions(),
      }),
    );
    const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
    if (result.kind === "pushed") return jsonResponse(result.result, 201, headers);
    return jsonResponse(
      { received: result.received, total: result.total },
      result.kind === "conflict" ? 409 : 202,
      headers,
    );
  } catch (error) {
    return transferFailure(error);
  } finally {
    if (timer) clearTimeout(timer);
    source?.destroy();
  }
}

function contentRange(value: string | null): UploadRange | null {
  if (value === null) return null;
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(value);
  if (match) {
    const start = Number(match[1]);
    const end = Number(match[2]);
    const total = Number(match[3]);
    if ([start, end, total].every(Number.isSafeInteger) && start <= end && end < total) {
      return { start, end, total };
    }
  }
  throw new PushError("bad_content_range", "Expected Content-Range: bytes start-end/total", 400);
}

export const PUT = writerRoute(put);
