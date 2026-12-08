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

/**
 * One lock table per process. OpenCode can load the plugin again for another
 * location (for example a worktree); sharing the table keeps those instances
 * from overwriting each other's read-modify-write cycles in the same process.
 */
export const sharedTeamLocks = new KeyedMutex();

export type WaitOutcome = "signaled" | "timeout" | "aborted";

interface Waiter {
  finish: (outcome: WaitOutcome) => void;
}

/**
 * Event-driven waiter used by `team_wait`. It avoids polling: the event router
 * and message/spawn paths call `notify`, and the waiter resolves once.
 * A version counter closes the gap between checking the team and registering.
 */
export class TeamNotifier {
  private readonly waiters = new Map<string, Set<Waiter>>();
  private readonly versions = new Map<string, number>();

  version(teamID: string): number {
    return this.versions.get(teamID) ?? 0;
  }

  notify(teamID: string): void {
    this.versions.set(teamID, this.version(teamID) + 1);
    const set = this.waiters.get(teamID);
    if (!set) return;
    this.waiters.delete(teamID);
    for (const waiter of [...set]) {
      waiter.finish("signaled");
    }
  }

  notifyAll(): void {
    for (const teamID of [...this.waiters.keys()]) {
      this.notify(teamID);
    }
  }

  wait(
    teamID: string,
    timeoutMs: number,
    signal?: AbortSignal,
    afterVersion?: number,
  ): Promise<WaitOutcome> {
    return new Promise<WaitOutcome>((resolve) => {
      if (signal?.aborted) {
        resolve("aborted");
        return;
      }
      if (afterVersion !== undefined && this.version(teamID) !== afterVersion) {
        resolve("signaled");
        return;
      }

      let settled = false;
      let timer: ReturnType<typeof setTimeout>;
      let set: Set<Waiter> | undefined;
      let waiter: Waiter;
      let onAbort: (() => void) | undefined;

      const finish = (outcome: WaitOutcome): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal && onAbort) {
          signal.removeEventListener("abort", onAbort);
        }
        set?.delete(waiter);
        if (set && set.size === 0 && this.waiters.get(teamID) === set) {
          this.waiters.delete(teamID);
        }
        resolve(outcome);
      };

      waiter = { finish };
      timer = setTimeout(() => finish("timeout"), timeoutMs);

      if (signal) {
        onAbort = () => finish("aborted");
        signal.addEventListener("abort", onAbort, { once: true });
      }

      set = this.waiters.get(teamID);
      if (!set) {
        set = new Set();
        this.waiters.set(teamID, set);
      }
      set.add(waiter);

      if (afterVersion !== undefined && this.version(teamID) !== afterVersion) {
        finish("signaled");
      }
    });
  }
}

/**
 * Waiters must be process-wide too: the lead-location instance applies the
 * events while a worktree-location instance may be the one waiting.
 */
export const sharedTeamNotifier = new TeamNotifier();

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
