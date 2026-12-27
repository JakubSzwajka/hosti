import { WriterEpoch } from "@hosti/catalog";
import { Schema } from "effect";
import { readBoundedBody } from "@/server/serving/bounded-body";

export const EPOCH_HEADER = "x-small-app-epoch";
const MAX_BODY_BYTES = 1024;
const FenceBody = Schema.Struct({ epoch: WriterEpoch });
const decodeFenceBody = Schema.decodeUnknownOption(Schema.fromJsonString(FenceBody), {
  onExcessProperty: "error",
});

export async function readFenceEpoch(request: Request): Promise<string | null> {
  const header = request.headers.get(EPOCH_HEADER);
  if (header === null) return null;
  const bytes = await readBoundedBody(request, MAX_BODY_BYTES);
  if (!bytes) return null;
  const body = decodeFenceBody(new TextDecoder().decode(bytes));
  if (body._tag === "None" || body.value.epoch !== header) return null;
  return body.value.epoch;
}
