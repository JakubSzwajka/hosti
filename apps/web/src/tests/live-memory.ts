import { setImmediate } from "node:timers/promises";

export async function measureLiveMemory<T>(run: (checkpoint: () => Promise<void>) => Promise<T>) {
  const gc = global.gc;
  if (!gc) throw new Error("Memory tests require an isolated --expose-gc worker");
  const collect = async () => {
    await gc({ type: "major", execution: "async" });
    await setImmediate();
  };
  await collect();
  const baseline = process.memoryUsage();
  const peak = { rss: baseline.rss, arrayBuffers: baseline.arrayBuffers };
  let active: Promise<void> | undefined;
  let samplingError: unknown;
  let uploading = true;
  let duringUploadCheckpoints = 0;
  let checkpoints = 0;
  const checkpoint = () => {
    if (active) return active;
    peak.rss = Math.max(peak.rss, process.memoryUsage().rss);
    active = collect()
      .then(() => {
        const current = process.memoryUsage();
        peak.rss = Math.max(peak.rss, current.rss);
        peak.arrayBuffers = Math.max(peak.arrayBuffers, current.arrayBuffers);
        checkpoints++;
        if (uploading) duringUploadCheckpoints++;
      })
      .finally(() => {
        active = undefined;
      });
    return active;
  };
  // Wait after each GC: a fixed interval starves the upload when one GC takes longer than it.
  let timer: NodeJS.Timeout | undefined;
  const scheduleSample = () => {
    timer = setTimeout(() => {
      void checkpoint()
        .catch((error: unknown) => {
          samplingError = error;
        })
        .finally(() => {
          if (uploading) scheduleSample();
        });
    }, 50);
  };
  scheduleSample();
  let value: T;
  try {
    value = await run(checkpoint);
  } finally {
    uploading = false;
    clearTimeout(timer);
    await active;
  }
  await checkpoint();
  if (samplingError !== undefined) throw samplingError;
  return {
    value,
    baseline: { rss: baseline.rss, arrayBuffers: baseline.arrayBuffers },
    peak,
    growth: {
      rss: peak.rss - baseline.rss,
      arrayBuffers: peak.arrayBuffers - baseline.arrayBuffers,
    },
    checkpoints,
    duringUploadCheckpoints,
    arrayBuffersMetric: "post-major-GC live bytes",
    rssMetric: "raw diagnostic only",
    gc: "major",
    pauseMs: 50,
    workerPid: process.pid,
  };
}
