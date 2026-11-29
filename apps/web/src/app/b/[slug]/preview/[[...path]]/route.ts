import { servePreviewRequest } from "@/server/serving/serve-preview";
import { headResponse } from "@/server/serving/respond";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request: Request): Promise<Response> {
  return servePreviewRequest(request);
}

export async function HEAD(request: Request): Promise<Response> {
  return headResponse(await GET(request));
}
