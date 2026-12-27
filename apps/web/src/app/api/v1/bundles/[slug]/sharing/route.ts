import { sharingBody } from "@hosti/bundles";
import { requirePushScope } from "@/app/_http/push-access";
import { runAppUseCase } from "@/app/_http/run-use-case";
import { errorResponse, failureResponse, jsonResponse } from "@/server/api-responses";
import { publicBaseUrl } from "@/server/config";
import { readBoundedBody } from "@/server/serving/bounded-body";
import { setBundleSharing } from "@/use-cases/set-sharing";
import { showBundle } from "@/use-cases/show-bundle";
import { writerRoute } from "@/app/_http/writer-route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 16 * 1024;

type Context = { params: Promise<{ slug: string }> };

async function put(request: Request, context: Context): Promise<Response> {
  const access = await requirePushScope(request, "share");
  if (!access.ok) return access.response;
  const { slug } = await context.params;
  try {
    if (!(await runAppUseCase(showBundle(slug)))) return noSuchBundle(slug);

    const bytes = await readBoundedBody(request, MAX_BODY_BYTES).catch(() => Buffer.alloc(0));
    if (!bytes) return errorResponse("too_large", "Sharing settings are too large", 413);
    const text = new TextDecoder().decode(bytes);
    const body = text.trim() ? (JSON.parse(text) as { mode?: unknown; pin?: unknown }) : {};
    const fresh = await runAppUseCase(
      setBundleSharing({ slug, mode: body.mode, pin: body.pin, pinSource: "json" }),
    );
    if (!fresh) return noSuchBundle(slug);
    return jsonResponse(sharingBody(fresh, publicBaseUrl(request)));
  } catch (error) {
    return failureResponse(error);
  }
}

function noSuchBundle(slug: string): Response {
  return errorResponse("no_such_bundle", `No bundle is called "${slug}"`, 404);
}

export const PUT = writerRoute(put);
