import { GitLabError } from './gitlab.ts';

type Job = { run: () => Promise<void>; reject: (error: Error) => void };

export class DirectRequests {
  private readonly foreground: Job[] = [];
  private readonly background: Job[] = [];
  private foregroundActive = 0;
  private backgroundActive = 0;
  private retryAt = 0;
  private stopped = false;

  run<T>(operation: () => Promise<T>, background: boolean): Promise<T> {
    if (this.stopped) return Promise.reject(new Error('The GitLab connection changed.'));
    return new Promise<T>((resolve, reject) => {
      const queue = background ? this.background : this.foreground;
      queue.push({ reject, run: async () => {
        const wait = Math.ceil((this.retryAt - Date.now()) / 1000);
        if (wait > 0) { reject(new GitLabError(429, wait)); return; }
        try {
          const value = await operation();
          if (this.stopped) throw new Error('The GitLab connection changed.');
          resolve(value);
        } catch (error) {
          if (error instanceof GitLabError && error.status === 429) {
            this.retryAt = Math.max(this.retryAt, Date.now() + 1000 * (error.retryAfter ?? 30));
          }
          reject(error);
        }
      } });
      this.drain();
    });
  }

  stop() {
    this.stopped = true;
    for (const job of [...this.foreground.splice(0), ...this.background.splice(0)]) {
      job.reject(new Error('The GitLab connection changed.'));
    }
  }

  private drain() {
    while (this.foregroundActive + this.backgroundActive < 6) {
      const foreground = this.foreground.shift();
      const job = foreground ?? (this.backgroundActive < 2 ? this.background.shift() : undefined);
      if (!job) return;
      if (foreground) this.foregroundActive++;
      else this.backgroundActive++;
      void job.run().finally(() => {
        if (foreground) this.foregroundActive--;
        else this.backgroundActive--;
        this.drain();
      });
    }
  }
}
