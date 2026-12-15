import { AppError } from '../../common/errors/app-error.js';

interface SingleFlightEntry<T> {
  promise: Promise<T>;
  controller: AbortController;
  waiters: number;
}

/**
 * Coalesces identical concurrent async operations under a single shared execution
 * while isolating per-caller AbortSignals:
 * - If one coalesced caller aborts, only that caller rejects immediately;
 *   the shared upstream work continues for remaining callers.
 * - If ALL attached callers abort, the shared internal AbortController aborts
 *   the upstream operation so no orphaned background work remains running.
 */
export class SingleFlightCoordinator<T> {
  private readonly inFlight = new Map<string, SingleFlightEntry<T>>();

  public get activeCount(): number {
    return this.inFlight.size;
  }

  public run(
    key: string,
    executor: (sharedSignal: AbortSignal) => Promise<T>,
    options?: {
      signal?: AbortSignal;
      onCoalesced?: () => void;
    },
  ): Promise<T> {
    if (options?.signal?.aborted) {
      return Promise.reject(
        new AppError(504, 'AI_TIMEOUT', 'Request was cancelled by client.', {
          category: 'REQUEST_TIMEOUT',
          terminationReason: 'CLIENT_CANCELLED',
          retryable: false,
          alreadyRetried: false,
        }),
      );
    }

    let entry = this.inFlight.get(key);
    if (entry && !entry.controller.signal.aborted) {
      options?.onCoalesced?.();
    } else {
      const controller = new AbortController();
      const created: SingleFlightEntry<T> = {
        controller,
        waiters: 0,
        promise: Promise.resolve() as Promise<T>,
      };
      created.promise = Promise.resolve()
        .then(() => executor(controller.signal))
        .finally(() => {
          if (this.inFlight.get(key) === created) {
            this.inFlight.delete(key);
          }
        });
      // Prevent unhandled rejection when all waiters detach after aborting
      created.promise.catch(() => {});
      this.inFlight.set(key, created);
      entry = created;
    }

    entry.waiters += 1;
    const callerSignal = options?.signal;

    if (!callerSignal) {
      return entry.promise.finally(() => {
        entry!.waiters = Math.max(0, entry!.waiters - 1);
      });
    }

    return new Promise<T>((resolve, reject) => {
      let settled = false;

      const detach = () => {
        callerSignal.removeEventListener('abort', onCallerAbort);
        entry!.waiters = Math.max(0, entry!.waiters - 1);
        if (entry!.waiters === 0) {
          // Immediately evict from inFlight so subsequent callers / retries start a fresh execution
          // rather than coalescing onto an already-aborted entry while it unwinds.
          if (this.inFlight.get(key) === entry) {
            this.inFlight.delete(key);
          }
          if (!entry!.controller.signal.aborted) {
            entry!.controller.abort();
          }
        }
      };

      const onCallerAbort = () => {
        if (settled) return;
        settled = true;
        detach();
        reject(
          new AppError(504, 'AI_TIMEOUT', 'Request was cancelled by client.', {
            category: 'REQUEST_TIMEOUT',
            terminationReason: 'CLIENT_CANCELLED',
            retryable: false,
            alreadyRetried: false,
          }),
        );
      };

      callerSignal.addEventListener('abort', onCallerAbort, { once: true });

      entry!.promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          callerSignal.removeEventListener('abort', onCallerAbort);
          entry!.waiters = Math.max(0, entry!.waiters - 1);
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          callerSignal.removeEventListener('abort', onCallerAbort);
          entry!.waiters = Math.max(0, entry!.waiters - 1);
          reject(err);
        },
      );
    });
  }

  public clear(): void {
    for (const entry of this.inFlight.values()) {
      entry.controller.abort();
    }
    this.inFlight.clear();
  }
}
