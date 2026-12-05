import { headResponse, hostiNotFound } from "@/server/serving/respond";
import { linkCardImageResponse } from "@/server/serving/link-card-image";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ image: string }> };

export async function GET(_request: Request, context: Context): Promise<Response> {
  const { image } = await context.params;
  return (await linkCardImageResponse(image)) ?? hostiNotFound();
}

export async function HEAD(request: Request, context: Context): Promise<Response> {
  return headResponse(await GET(request, context));
}
