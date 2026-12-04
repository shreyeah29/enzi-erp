import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Env } from '../config/env.js';
import {
  base32Decode,
  base32Encode,
  decrypt,
  encrypt,
  type Keyring,
  keyringFromEnv,
  needsReencrypt,
  totp,
  verifyTotp,
} from './crypto.js';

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

describe('keyring (M10)', () => {
  const legacy = randomBytes(32);
  const a = randomBytes(32);
  const b = randomBytes(32);
  const ring = (current: string): Keyring => ({
    currentKid: current,
    keys: new Map([
      ['a', a],
      ['b', b],
    ]),
    legacy,
  });

  it('writes v2 with the key id and still reads legacy v1 ciphertext', () => {
    const r = ring('a');
    const c = encrypt('acct-123', r);
    expect(c.startsWith('v2:a:')).toBe(true);
    expect(decrypt(c, r)).toBe('acct-123');
    const old = encrypt('acct-old', legacy); // v1, as written before key ids existed
    expect(old.startsWith('v1:')).toBe(true);
    expect(decrypt(old, r)).toBe('acct-old');
    expect(needsReencrypt(old, r)).toBe(true);
  });

  it('decrypts with a retired key after rotation, and flags it for re-encryption', () => {
    const before = encrypt('ifsc', ring('a'));
    const rotated = ring('b');
    expect(decrypt(before, rotated)).toBe('ifsc');
    expect(needsReencrypt(before, rotated)).toBe(true);
    expect(encrypt('x', rotated).startsWith('v2:b:')).toBe(true);
    const unknown: Keyring = { currentKid: 'c', keys: new Map([['c', randomBytes(32)]]), legacy };
    expect(() => decrypt(before, unknown)).toThrow(/not in the keyring/);
  });

  it('builds the ring from the environment', () => {
    const base = { DATA_ENCRYPTION_KEY: legacy.toString('base64') } as Env;
    expect(keyringFromEnv(base).currentKid).toBe('k0');
    const multi = {
      ...base,
      DATA_ENCRYPTION_KEYS: `a:${a.toString('base64')},b:${b.toString('base64')}`,
      DATA_ENCRYPTION_KEY_ID: 'b',
    } as Env;
    const r = keyringFromEnv(multi);
    expect(r.currentKid).toBe('b');
    expect(decrypt(encrypt('v', ring('a')), r)).toBe('v');
  });
});
