export const WINDOWS = Object.freeze({
  '15m': { ms: 15 * 60_000, bucketMs: 15_000 },
  '1h': { ms: 60 * 60_000, bucketMs: 60_000 },
  '6h': { ms: 6 * 60 * 60_000, bucketMs: 5 * 60_000 },
  '24h': { ms: 24 * 60 * 60_000, bucketMs: 15 * 60_000 },
});

export function buildMetrics(store, sources, windowKey = '15m', now = Date.now()) {
  const spec = WINDOWS[windowKey];
  if (!spec) return null;
  const alignedNow = Math.floor(now / spec.bucketMs) * spec.bucketMs;
  const from = alignedNow - spec.ms + spec.bucketMs;
  const rows = store.listProbeSamples(from);
  const buckets = [];
  for (let t = from; t <= alignedNow; t += spec.bucketMs) buckets.push(t);
  const bySource = new Map();
  for (const source of sources) {
    bySource.set(source.sourceId, {
      sourceId: source.sourceId,
      name: source.name,
      samples: 0,
      okSamples: 0,
      latencySum: 0,
      latencySamples: 0,
      latencyMin: null,
      latencyMax: null,
      buckets: new Map(),
    });
  }
  for (const row of rows) {
    const agg = bySource.get(row.sourceId);
    if (!agg) continue;
    const bucketTime = Math.floor(row.ts / spec.bucketMs) * spec.bucketMs;
    let bucket = agg.buckets.get(bucketTime);
    if (!bucket) {
      bucket = { samples: 0, ok: 0, latencySum: 0, latencySamples: 0, maxLatency: null };
      agg.buckets.set(bucketTime, bucket);
    }
    agg.samples += 1;
    bucket.samples += 1;
    if (row.ok) {
      agg.okSamples += 1;
      bucket.ok += 1;
      if (row.latencyMs !== null && row.latencyMs !== undefined) {
        agg.latencySum += row.latencyMs;
        agg.latencySamples += 1;
        agg.latencyMin = agg.latencyMin === null ? row.latencyMs : Math.min(agg.latencyMin, row.latencyMs);
        agg.latencyMax = agg.latencyMax === null ? row.latencyMs : Math.max(agg.latencyMax, row.latencyMs);
        bucket.latencySum += row.latencyMs;
        bucket.latencySamples += 1;
        bucket.maxLatency = bucket.maxLatency === null ? row.latencyMs : Math.max(bucket.maxLatency, row.latencyMs);
      }
    }
  }
  return {
    window: windowKey,
    bucketMs: spec.bucketMs,
    from,
    to: alignedNow,
    sources: [...bySource.values()].map((agg) => ({
      sourceId: agg.sourceId,
      name: agg.name,
      samples: agg.samples,
      okSamples: agg.okSamples,
      successRate: agg.samples ? Math.round((agg.okSamples / agg.samples) * 1000) / 10 : null,
      avgLatencyMs: agg.latencySamples ? Math.round((agg.latencySum / agg.latencySamples) * 10) / 10 : null,
      minLatencyMs: agg.latencyMin,
      maxLatencyMs: agg.latencyMax,
      points: buckets.map((t) => {
        const bucket = agg.buckets.get(t);
        if (!bucket) return { t, samples: 0, successRate: null, avgLatencyMs: null, maxLatencyMs: null };
        return {
          t,
          samples: bucket.samples,
          successRate: Math.round((bucket.ok / bucket.samples) * 1000) / 10,
          avgLatencyMs: bucket.latencySamples ? Math.round((bucket.latencySum / bucket.latencySamples) * 10) / 10 : null,
          maxLatencyMs: bucket.maxLatency,
        };
      }),
    })),
  };
}
