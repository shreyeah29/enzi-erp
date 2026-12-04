// Shared helpers for the k6 scripts (k6 JavaScript runtime, not Node). No remote modules: runs offline.

/** API base: BASE_URL (default http://localhost:3100) + /api/v1. */
export const API = `${__ENV.BASE_URL || 'http://localhost:3100'}/api/v1`;

/** RFC 4122 v4 id for Idempotency-Key headers. */
export function uuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

export function headers(token, extra = {}) {
  const h = { 'Content-Type': 'application/json', 'Idempotency-Key': uuid(), ...extra };
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

export const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
