const MAX_FORM_BYTES = 64 * 1024;

export async function readBoundedBody(
  request: Request,
  maxBytes: number,
): Promise<Buffer<ArrayBuffer> | null> {
  if (Number(request.headers.get("content-length")) > maxBytes) return null;
  if (!request.body) return Buffer.alloc(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
}

export async function readBoundedForm(request: Request): Promise<FormData | null> {
  const body = await readBoundedBody(request, MAX_FORM_BYTES);
  if (!body) return null;
  return new Response(body, { headers: request.headers }).formData();
}

export function formTooLarge(): Response {
  return new Response("That form is too large", { status: 413 });
}
