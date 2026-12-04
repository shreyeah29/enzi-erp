import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { base32Decode, base32Encode, decrypt, encrypt, totp, verifyTotp } from './crypto.js';

describe('crypto', () => {
  it('round-trips AES-GCM', () => {
    const key = randomBytes(32);
    expect(decrypt(encrypt('secret', key), key)).toBe('secret');
    expect(() => decrypt(encrypt('secret', key), randomBytes(32))).toThrow();
  });

  it('matches the RFC 6238 SHA-1 test vector', () => {
    const secret = base32Encode(Buffer.from('12345678901234567890'));
    expect(base32Decode(secret).toString()).toBe('12345678901234567890');
    expect(totp(secret, 59_000)).toBe('287082');
    expect(totp(secret, 1111111109_000)).toBe('081804');
    expect(verifyTotp(secret, '287082', 59_000 + 25_000)).toBe(true);
    expect(verifyTotp(secret, '000000', 59_000)).toBe(false);
  });
});
