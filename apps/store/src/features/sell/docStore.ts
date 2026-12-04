import { useCallback, useState } from 'react';

/**
 * The open POS document of this till (a sale cart, or a return / exchange), kept in the browser so a refresh does
 * not lose it (spec §10.3 "Cart building: kept in the browser and mirrored to the server cart"). The server cart is
 * the source of truth; this only remembers its id, the customer's phone (needed for member OTPs) and the pending
 * completion attempt.
 *
 * `pendingCompletion` is the Idempotency-Key and till timestamp of a completion whose result the till never saw. A
 * retry sends exactly the same key and body, so the API completes the sale once (spec §6.7 failures, §7.5). It is
 * NOT an offline queue: nothing is sent unless the cashier presses Complete while online (AC-28).
 */
export interface DocState {
  saleId: string;
  phone?: string;
  pendingCompletion?: { key: string; clientTimestamp: string };
}

export type DocKind = 'sale' | 'return';
const storageKey = (kind: DocKind, registerId: string) => `enzi.store.${kind}.${registerId}`;

export function loadDoc(kind: DocKind, registerId: string): DocState | null {
  try {
    const raw = localStorage.getItem(storageKey(kind, registerId));
    return raw ? (JSON.parse(raw) as DocState) : null;
  } catch {
    return null;
  }
}

function saveDoc(kind: DocKind, registerId: string, v: DocState | null) {
  try {
    if (v) localStorage.setItem(storageKey(kind, registerId), JSON.stringify(v));
    else localStorage.removeItem(storageKey(kind, registerId));
  } catch {
    // storage unavailable: the document lives until reload
  }
}

/** The till's open document of one kind, persisted per register. */
export function usePersistentDoc(kind: DocKind, registerId: string) {
  const [doc, setDocState] = useState<DocState | null>(() => loadDoc(kind, registerId));
  const setDoc = useCallback(
    (next: DocState | null | ((prev: DocState | null) => DocState | null)) => {
      setDocState((prev) => {
        const v = typeof next === 'function' ? next(prev) : next;
        saveDoc(kind, registerId, v);
        return v;
      });
    },
    [kind, registerId],
  );
  return [doc, setDoc] as const;
}
