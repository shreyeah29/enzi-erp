import { useCallback, useRef, useState } from 'react';
import { isApiError, newIdempotencyKey } from './client.js';

export interface IdempotentAction<A extends unknown[], R> {
  /** Run the action. A retry after a failure reuses the same Idempotency-Key; success starts a fresh key. */
  run: (...args: A) => Promise<R>;
  busy: boolean;
  error: unknown;
  /** The key the next run will use (exposed for tests and persisted drafts). */
  key: () => string;
  /** Forget the pending key, e.g. when the user changes what they are sending. */
  reset: () => void;
}

/**
 * One Idempotency-Key per user action (spec §7.5): the key is created when the user first triggers the action and
 * kept while it fails, so tapping "Retry" after a dropped connection sends the same key and the API applies the
 * action once. Pass `persisted` to keep the key outside the component (the inspection draft stores its submit key so
 * a retry after an app restart still reuses it).
 */
export function useIdempotentAction<A extends unknown[], R>(
  fn: (key: string, ...args: A) => Promise<R>,
  persisted?: { get: () => string | undefined; set: (key: string | undefined) => void },
): IdempotentAction<A, R> {
  const local = useRef<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const store = useRef(persisted);
  store.current = persisted;

  const key = useCallback(() => {
    const p = store.current;
    let k = p ? p.get() : local.current;
    if (!k) {
      k = newIdempotencyKey();
      if (p) p.set(k);
      else local.current = k;
    }
    return k;
  }, []);

  const reset = useCallback(() => {
    if (store.current) store.current.set(undefined);
    else local.current = undefined;
  }, []);

  const run = useCallback(
    async (...args: A) => {
      const k = key();
      setBusy(true);
      setError(null);
      try {
        const out = await fnRef.current(k, ...args);
        reset();
        return out;
      } catch (e) {
        // The API saw this key with a different body (the user changed the data after a lost response): the next
        // run is a new action and needs a new key.
        if (isApiError(e) && e.code === 'IDEMPOTENCY_KEY_REUSED') reset();
        setError(e);
        throw e;
      } finally {
        setBusy(false);
      }
    },
    [key, reset],
  );

  return { run, busy, error, key, reset };
}
