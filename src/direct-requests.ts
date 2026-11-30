import { GitLabError } from './gitlab.ts';

type Job = {
  controller: AbortController;
  background: boolean;
  consumers: number;
  promise: Promise<unknown>;
  run: () => Promise<void>;
  reject: (error: unknown) => void;
};

export class DirectRequests {
  private readonly foreground = new Set<Job>();
  private readonly background = new Set<Job>();
  private readonly running = new Set<Job>();
  private readonly reads = new Map<string, Job>();
  private backgroundActive = 0;
  private retryAt = 0;
  private stopped = false;

  run<T>(operation: (signal: AbortSignal) => Promise<T>, background: boolean, key?: string, signal?: AbortSignal): Promise<T> {
    if (this.stopped) return Promise.reject(new Error('The GitLab connection changed.'));
    if (signal?.aborted) return Promise.reject(signal.reason);
    let job = key ? this.reads.get(key) : undefined;
    if (job?.controller.signal.aborted) job = undefined;
    if (!job) {
      job = this.enqueue(operation, background, key);
    } else if (!background && this.background.delete(job)) {
      job.background = false;
      this.foreground.add(job);
    }
    const result = this.subscribe<T>(job, signal);
    this.drain();
    return result;
  }

  private enqueue(operation: (signal: AbortSignal) => Promise<unknown>, background: boolean, key?: string) {
    const controller = new AbortController();
    let resolve!: (value: unknown) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<unknown>((done, fail) => { resolve = done; reject = fail; });
    const job: Job = { controller, background, consumers: 0, promise, reject, run: async () => {
      const wait = Math.ceil((this.retryAt - Date.now()) / 1000);
      if (wait > 0) { reject(new GitLabError(429, wait)); return; }
      try {
        controller.signal.throwIfAborted();
        const value = await operation(controller.signal);
        controller.signal.throwIfAborted();
        resolve(value);
      } catch (error) {
        if (error instanceof GitLabError && error.status === 429) {
          this.retryAt = Math.max(this.retryAt, Date.now() + 1000 * (error.retryAfter ?? 30));
        }
        reject(error);
      }
    } };
    if (key) {
      this.reads.set(key, job);
      const clear = () => { if (this.reads.get(key) === job) this.reads.delete(key); };
      void promise.then(clear, clear);
    }
    (background ? this.background : this.foreground).add(job);
    return job;
  }

  private subscribe<T>(job: Job, signal?: AbortSignal): Promise<T> {
    job.consumers++;
    if (!signal) return job.promise as Promise<T>;
    return new Promise<T>((resolve, reject) => {
      const abort = () => {
        job.consumers--;
        reject(signal.reason);
        if (job.consumers) return;
        job.controller.abort(signal.reason);
        if (this.foreground.delete(job) || this.background.delete(job)) job.reject(signal.reason);
      };
      signal.addEventListener('abort', abort, { once: true });
      const remove = () => signal.removeEventListener('abort', abort);
      void job.promise.then(value => { remove(); resolve(value as T); }, error => { remove(); reject(error); });
    });
  }

  stop() {
    this.stopped = true;
    const error = new Error('The GitLab connection changed.');
    for (const job of [...this.running, ...this.foreground, ...this.background]) {
      job.controller.abort(error);
      job.reject(error);
    }
    this.foreground.clear();
    this.background.clear();
    this.reads.clear();
  }

  private drain() {
    while (!this.stopped && this.running.size < 6) {
      const job = this.foreground.values().next().value ??
        (this.backgroundActive < 2 ? this.background.values().next().value : undefined);
      if (!job) return;
      if (this.background.delete(job)) this.backgroundActive++;
      else this.foreground.delete(job);
      this.running.add(job);
      void job.run().finally(() => {
        if (job.background) this.backgroundActive--;
        this.running.delete(job);
        this.drain();
      });
    }
  }
}
