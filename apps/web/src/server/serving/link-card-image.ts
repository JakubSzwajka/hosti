import fs from "node:fs/promises";
import path from "node:path";
import { LINK_CARD_IMAGES } from "@hosti/serving";

const CARD_FILES = new Set(Object.values(LINK_CARD_IMAGES).map((url) => path.posix.basename(url)));
const CARD_CACHE_CONTROL = "public, max-age=2592000";

function cardDir(): string {
  return path.resolve(/* turbopackIgnore: true */ process.cwd(), "og");
}

export async function linkCardImageResponse(name: string): Promise<Response | null> {
  if (!CARD_FILES.has(name)) return null;
  const bytes = await fs.readFile(path.join(cardDir(), name)).catch(() => null);
  if (!bytes) return null;
  return new Response(new Uint8Array(bytes), {
    headers: {
      "Content-Type": "image/png",
      "Content-Length": String(bytes.length),
      "Cache-Control": CARD_CACHE_CONTROL,
      "X-Content-Type-Options": "nosniff",
    },
  });
}
