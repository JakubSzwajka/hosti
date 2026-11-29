import { Context, type Effect } from "effect";
import type { StorageError } from "./storage-error";

export class StagingSpace extends Context.Service<
  StagingSpace,
  { availableBytes(directory: string): Effect.Effect<bigint, StorageError> }
>()("@hosti/storage/StagingSpace") {}
