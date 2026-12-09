/**
 * G10C — upper bound for one awaited call. Rejects with a `TimeoutError`
 * when `promise` has not settled within `ms`. The underlying work is not
 * cancelled; its late result is ignored (the timer never keeps the process
 * alive). Used at call sites only, so the wrapped code is not changed.
 */
export class CallTimeoutError extends Error {
  constructor() {
    super('call_timeout');
    this.name = 'TimeoutError';
  }
}

export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CallTimeoutError()), ms);
    (timer as { unref?: () => void }).unref?.();
  });
  return Promise.race([promise, expired]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}
