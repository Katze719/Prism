export async function mapLimit<T, R>(items: T[], count: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const output: R[] = [];
  let next = 0;
  let failed = false;
  let reason: unknown;
  await Promise.all(Array.from({ length: Math.min(items.length, count) }, async () => {
    while (next < items.length && !failed) {
      const index = next++;
      try { output[index] = await worker(items[index]); }
      catch (value) { if (!failed) { failed = true; reason = value; } }
    }
  }));
  if (failed) throw reason;
  return output;
}
