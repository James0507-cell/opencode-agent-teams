/**
 * Serializes read-modify-write operations per team. OpenCode runs one server
 * process per installation, so an in-process mutex is sufficient for the MVP;
 * multi-process coordination is an explicit non-goal.
 */
export class KeyedMutex {
  private readonly chains = new Map<string, Promise<unknown>>();

  run<T>(key: string, work: () => Promise<T> | T): Promise<T> {
    const previous = this.chains.get(key) ?? Promise.resolve();
    const next = previous.then(work, work);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.chains.set(key, tail);
    void tail.finally(() => {
      if (this.chains.get(key) === tail) this.chains.delete(key);
    });
    return next;
  }
}

interface Waiter {
  resolve: (signaled: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
}

/**
 * Event-driven waiter used by `team_wait`. It avoids polling: the event router
 * and message/spawn paths call `notify`, and the waiter resolves once.
 */
export class TeamNotifier {
  private readonly waiters = new Map<string, Set<Waiter>>();

  notify(teamID: string): void {
    const set = this.waiters.get(teamID);
    if (!set) return;
    this.waiters.delete(teamID);
    for (const waiter of set) {
      waiter.resolve(true);
      this.cleanup(waiter);
    }
  }

  notifyAll(): void {
    for (const teamID of [...this.waiters.keys()]) {
      this.notify(teamID);
    }
  }

  wait(teamID: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      if (signal?.aborted) {
        resolve(false);
        return;
      }
      const waiter: Waiter = {
        resolve,
        timer: setTimeout(() => {
          this.remove(teamID, waiter);
          resolve(false);
        }, timeoutMs),
      };
      waiter.onAbort = () => {
        this.remove(teamID, waiter);
        resolve(false);
      };
      if (signal) {
        waiter.signal = signal;
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      let set = this.waiters.get(teamID);
      if (!set) {
        set = new Set();
        this.waiters.set(teamID, set);
      }
      set.add(waiter);
    });
  }

  private cleanup(waiter: Waiter): void {
    clearTimeout(waiter.timer);
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener("abort", waiter.onAbort);
    }
  }

  private remove(teamID: string, waiter: Waiter): void {
    this.cleanup(waiter);
    const set = this.waiters.get(teamID);
    if (!set) return;
    set.delete(waiter);
    if (set.size === 0) this.waiters.delete(teamID);
  }
}

/** Abortable delay used by the event-stream reconnect loop. */
export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
