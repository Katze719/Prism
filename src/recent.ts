export class Recent<T> {
  private readonly values = new Map<string, { until: number; shared: boolean; promise: Promise<T> }>();
  constructor(readonly ttl: number, readonly limit = 1000) {}

  get(key: string, compute: () => Promise<T>, sharePending = true) {
    const existing = this.values.get(key);
    if (existing && existing.until > Date.now() && (existing.until !== Infinity || sharePending && existing.shared)) return existing.promise;
    if (this.values.size >= this.limit) this.values.delete(this.values.keys().next().value!);
    const promise = Promise.resolve().then(compute);
    const value = { until: Infinity, shared: sharePending, promise };
    this.values.set(key, value);
    void promise.then(() => { value.until = Date.now() + this.ttl; }, () => {
      if (this.values.get(key) === value) this.values.delete(key);
    });
    return promise;
  }

  clear(prefix?: string) {
    if (prefix === undefined) { this.values.clear(); return; }
    for (const key of this.values.keys()) if (key.startsWith(prefix)) this.values.delete(key);
  }
}
