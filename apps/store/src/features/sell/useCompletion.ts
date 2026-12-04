import { useState } from 'react';
import { useApi } from '../../api/ApiProvider.js';
import { isApiError, newIdempotencyKey } from '../../api/client.js';
import type { CompletedSale } from '../../api/types.js';
import { useConnectivity } from '../../connectivity/ConnectivityProvider.js';
import type { DocKind, DocState } from './docStore.js';

/** Errors after which the next attempt must be a new request (new key and a fresh till timestamp). */
const FRESH_AFTER = new Set(['POS_OFFLINE_SALE_REJECTED', 'IDEMPOTENCY_KEY_REUSED']);

/**
 * Complete a sale or return (spec §6.7, §10.3, AC-28).
 * - Completion is refused locally while the till is not connected: nothing is queued.
 * - The first press fixes the Idempotency-Key and the till timestamp in the document state; a retry after a lost
 *   response sends exactly the same request, so the API applies it once (and replays the stored result).
 * - A network failure marks the API unreachable ("Waiting for connection") and keeps the cart and the key.
 */
export function useCompletion(
  kind: DocKind,
  doc: DocState | null,
  setDoc: (fn: (prev: DocState | null) => DocState | null) => void,
  onDone: (sale: CompletedSale) => void,
) {
  const api = useApi();
  const { connected, okSeq, reportNetworkError } = useConnectivity();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  // okSeq when a completion hit a network error; waiting until the API has answered a ping since then.
  const [failedAt, setFailedAt] = useState<number | null>(null);
  const waiting = failedAt !== null && okSeq === failedAt;

  const complete = async () => {
    if (!doc || busy) return;
    if (!connected) return;
    const pending = doc.pendingCompletion ?? {
      key: newIdempotencyKey(),
      clientTimestamp: new Date().toISOString(),
    };
    if (!doc.pendingCompletion) setDoc((d) => (d ? { ...d, pendingCompletion: pending } : d));
    setBusy(true);
    setError(null);
    setFailedAt(null);
    try {
      const body = { clientTimestamp: pending.clientTimestamp, receiptChannel: 'print' as const };
      const done =
        kind === 'sale'
          ? await api.pos.completeSale(doc.saleId, body, pending.key)
          : await api.pos.completeReturn(doc.saleId, body, pending.key);
      setDoc((d) => (d ? { ...d, pendingCompletion: undefined } : d));
      onDone(done);
    } catch (e) {
      if (isApiError(e) && e.code === 'NETWORK_ERROR') {
        reportNetworkError();
        setFailedAt(okSeq);
      } else if (
        isApiError(e) &&
        (FRESH_AFTER.has(e.code) || (e.status >= 400 && e.status < 500 && e.code !== 'REQUEST_IN_PROGRESS'))
      ) {
        // The API did not complete the sale and forgot the key: the next press is a new request.
        setDoc((d) => (d ? { ...d, pendingCompletion: undefined } : d));
      }
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return {
    complete,
    busy,
    error: waiting ? null : error,
    waiting: waiting || !connected,
    pending: !!doc?.pendingCompletion,
  };
}
