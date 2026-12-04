import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from './client.js';
import { useIdempotentAction } from './useIdempotentAction.js';

const problem = (code: string, status = 503) =>
  new ApiError({ type: 'about:blank', title: code, status, code });

describe('useIdempotentAction', () => {
  it('reuses the key when the user retries a failed action and starts a new key after success', async () => {
    const fn = vi
      .fn<(key: string) => Promise<string>>()
      .mockRejectedValueOnce(problem('NETWORK_ERROR', 0))
      .mockResolvedValueOnce('done')
      .mockResolvedValueOnce('again');
    const { result } = renderHook(() => useIdempotentAction(fn));

    await act(async () => {
      await result.current.run().catch(() => undefined);
    });
    expect(result.current.error).toBeTruthy();
    await act(async () => {
      await result.current.run();
    });
    await act(async () => {
      await result.current.run();
    });

    const [first, retry, next] = fn.mock.calls.map((c) => c[0]);
    expect(retry).toBe(first);
    expect(next).not.toBe(first);
  });

  it('starts a new key when the API says the key was used with a different body', async () => {
    const fn = vi
      .fn<(key: string) => Promise<void>>()
      .mockRejectedValueOnce(problem('IDEMPOTENCY_KEY_REUSED', 422))
      .mockResolvedValueOnce(undefined);
    const { result } = renderHook(() => useIdempotentAction(fn));
    await act(async () => {
      await result.current.run().catch(() => undefined);
    });
    await act(async () => {
      await result.current.run();
    });
    expect(fn.mock.calls[1]![0]).not.toBe(fn.mock.calls[0]![0]);
  });

  it('keeps the pending key in the given store (survives a remount)', async () => {
    let stored: string | undefined;
    const store = { get: () => stored, set: (k: string | undefined) => (stored = k) };
    const fn = vi.fn<(key: string) => Promise<void>>().mockRejectedValue(problem('SERVER', 503));
    const first = renderHook(() => useIdempotentAction(fn, store));
    await act(async () => {
      await first.result.current.run().catch(() => undefined);
    });
    first.unmount();
    const second = renderHook(() => useIdempotentAction(fn, store));
    await act(async () => {
      await second.result.current.run().catch(() => undefined);
    });
    expect(stored).toBeDefined();
    expect(fn.mock.calls[1]![0]).toBe(fn.mock.calls[0]![0]);
  });
});
