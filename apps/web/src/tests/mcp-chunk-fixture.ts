import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { base, dataDir, upload } from "./mcp-fixture";
import { signPreviewToken } from "./support";
import { PUT } from "@/app/api/mcp/uploads/[id]/route";
import { GET as preview } from "@/app/b/[slug]/preview/[[...path]]/route";

export function staged(url: string) {
  const id = new URL(url).pathname.split("/").pop() ?? "";
  return path.join(dataDir, "mcp-transfers", `${id}.part`);
}

export function putStream(url: string, body: Readable, range?: string) {
  return putBody(url, Readable.toWeb(body) as ReadableStream<Uint8Array>, range);
}

export function putBody(url: string, body: ReadableStream<Uint8Array>, range?: string) {
  const request = new Request(url, {
    method: "PUT",
    body,
    duplex: "half",
    headers: range === undefined ? {} : { "Content-Range": range },
  } as RequestInit);
  return PUT(request, {
    params: Promise.resolve({ id: new URL(url).pathname.split("/").pop() ?? "" }),
  });
}

export function part(url: string, bytes: Buffer, start: number, total: number) {
  return upload(url, bytes, {
    "Content-Range": `bytes ${start}-${start + bytes.length - 1}/${total}`,
  });
}

export async function digest(source: AsyncIterable<Uint8Array>) {
  const hash = createHash("sha256");
  for await (const chunk of source) hash.update(chunk);
  return hash.digest("hex");
}

export async function randomFile(file: string, size: number) {
  const handle = await fs.open(file, "w");
  const hash = createHash("sha256");
  try {
    for (let offset = 0; offset < size; offset += 64 * 1024) {
      const chunk = randomBytes(Math.min(64 * 1024, size - offset));
      hash.update(chunk);
      await handle.write(chunk);
    }
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
}

export function previewFile(slug: string, file: string, headers: HeadersInit = {}) {
  const grant = signPreviewToken(process.env.HOSTI_SECRET ?? "", slug);
  return preview(new Request(`${base}/b/${slug}/preview/~${grant}/${file}`, { headers }));
}
