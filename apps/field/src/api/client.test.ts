import { describe, expect, it, vi } from 'vitest';
import { ApiClient, newIdempotencyKey } from './client.js';
import { MemoryTokenStore } from './tokens.js';

const ok = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

function client(fetchImpl: typeof fetch) {
  return new ApiClient({ tokens: new MemoryTokenStore('t', 'r'), fetch: fetchImpl, retryDelayMs: 0 });
}

const headerOf = (init: RequestInit | undefined, name: string) => new Headers(init?.headers).get(name);

describe('ApiClient idempotency', () => {
  it('sends the Idempotency-Key header', async () => {
    const f = vi.fn<typeof fetch>(async () => ok({ ok: true }));
    await client(f).post('/field/me/punch', { direction: 'in' }, { idempotencyKey: 'key-12345678' });
    expect(headerOf(f.mock.calls[0]![1], 'Idempotency-Key')).toBe('key-12345678');
  });

  it('retries a network failure with the same key, so the API applies the action once', async () => {
    const f = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(ok({ id: 'p1' }));
    const out = await client(f).post(
      '/field/me/punch',
      { direction: 'in' },
      { idempotencyKey: 'abc-12345678' },
    );
    expect(out).toEqual({ id: 'p1' });
    expect(f).toHaveBeenCalledTimes(3);
    const keys = f.mock.calls.map((c) => headerOf(c[1], 'Idempotency-Key'));
    expect(new Set(keys)).toEqual(new Set(['abc-12345678']));
    expect(f.mock.calls.map((c) => c[1]?.body)).toEqual(Array(3).fill(JSON.stringify({ direction: 'in' })));
  });

  it('does not retry automatically when the request has no key', async () => {
    const f = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(client(f).post('/admin/x', {})).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('generates keys the API accepts', () => {
    const k = newIdempotencyKey();
    expect(k).toMatch(/^[\w-]{8,100}$/);
    expect(newIdempotencyKey()).not.toBe(k);
  });
});
