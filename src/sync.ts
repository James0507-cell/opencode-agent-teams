import { TeamError } from "./types";

/**
 * Serializes read-modify-write operations per team. OpenCode runs one server
 * process per installation, so an in-process mutex is sufficient for the MVP;
 * multi-process coordination is an explicit non-goal (ADR 0011).
 *
 * Acquire timeout (#28): a caller that cannot ENTER the critical section
 * within the bound fails with `LOCK_ACQUIRE_TIMEOUT` instead of queueing
 * forever behind a wedged holder, and its work is abandoned (never runs
 * late). The timeout bounds waiting only — a holder already inside the
 * section is not interrupted. `0` disables the timeout.
 */
export const DEFAULT_LOCK_ACQUIRE_TIMEOUT_MS = 30_000;

/** Largest delay `setTimeout` accepts without overflowing to 1ms. */
const MAX_TIMEOUT_MS = 2_147_483_647;

export interface KeyedMutexOptions {
  acquireTimeoutMs?: number;
}

export class KeyedMutex {
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly acquireTimeoutMs: number;

  constructor(options: KeyedMutexOptions = {}) {
    this.acquireTimeoutMs =
      options.acquireTimeoutMs ?? DEFAULT_LOCK_ACQUIRE_TIMEOUT_MS;
  }

  run<T>(
    key: string,
    work: () => Promise<T> | T,
    options?: KeyedMutexOptions,
  ): Promise<T> {
    const requestedTimeoutMs =
      options?.acquireTimeoutMs ?? this.acquireTimeoutMs;
    // Clamp over-range values: setTimeout overflows above 2^31-1ms and
    // would fire immediately. Non-positive/non-finite values keep the
    // disabled semantics checked below.
    const timeoutMs =
      requestedTimeoutMs > 0 && Number.isFinite(requestedTimeoutMs)
        ? Math.min(requestedTimeoutMs, MAX_TIMEOUT_MS)
        : requestedTimeoutMs;
    const previous = this.chains.get(key) ?? Promise.resolve();
    let abandoned = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const runWork = async (): Promise<T> => {
      if (abandoned) return undefined as T;
      // Work has started: the acquire bound no longer applies (#28).
      if (timer !== undefined) clearTimeout(timer);
      return work();
    };
    const executed = previous.then(runWork, runWork);
    const tail = executed.then(
      () => undefined,
      () => undefined,
    );
    this.chains.set(key, tail);
    void tail.finally(() => {
      if (this.chains.get(key) === tail) this.chains.delete(key);
    });
    if (!(timeoutMs > 0) || !Number.isFinite(timeoutMs)) return executed;

    const timedOut = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        abandoned = true;
        reject(
          new TeamError(
            "LOCK_ACQUIRE_TIMEOUT",
            `Timed out after ${timeoutMs}ms waiting for the lock for team "${key}"; the lock holder may be wedged. Retry the operation.`,
            { teamID: key, timeoutMs },
          ),
        );
      }, timeoutMs);
    });
    const clearTimer = (): void => {
      if (timer !== undefined) clearTimeout(timer);
    };
    void executed.then(clearTimer, clearTimer);
    return Promise.race([executed, timedOut]);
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
