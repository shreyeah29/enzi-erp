import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { type Env, parseKeyring } from '../config/env.js';

/**
 * Keyring for RESTRICTED column encryption (spec §13.3, SECURITY_REVIEW M10). New ciphertext is
 * "v2:<kid>:iv:tag:ciphertext" under the current key; "v1:iv:tag:ciphertext" (no key id) is the legacy format and
 * still decrypts with the legacy key (DATA_ENCRYPTION_KEY).
 */
export interface Keyring {
  currentKid: string;
  keys: Map<string, Buffer>;
  legacy: Buffer;
}
export type KeyMaterial = Buffer | Keyring;

const rings = new WeakMap<object, Keyring>();

/** The keyring for a validated environment (memoised per env object). */
export function keyringFromEnv(env: Env): Keyring {
  let r = rings.get(env);
  if (!r) {
    const legacy = Buffer.from(env.DATA_ENCRYPTION_KEY, 'base64');
    r = env.DATA_ENCRYPTION_KEYS
      ? { currentKid: env.DATA_ENCRYPTION_KEY_ID!, keys: parseKeyring(env.DATA_ENCRYPTION_KEYS), legacy }
      : { currentKid: 'k0', keys: new Map([['k0', legacy]]), legacy };
    rings.set(env, r);
  }
  return r;
}

/** Application-level encryption for RESTRICTED columns (spec §13.3): AES-256-GCM, base64 parts. */
export function encrypt(plain: string, key: KeyMaterial): string {
  const iv = randomBytes(12);
  const k = Buffer.isBuffer(key) ? key : key.keys.get(key.currentKid);
  if (!k) throw new Error('Current encryption key is missing from the keyring');
  const c = createCipheriv('aes-256-gcm', k, iv);
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  const parts = [iv.toString('base64'), c.getAuthTag().toString('base64'), ct.toString('base64')];
  return (Buffer.isBuffer(key) ? ['v1', ...parts] : ['v2', key.currentKid, ...parts]).join(':');
}

export function decrypt(token: string, key: KeyMaterial): string {
  const p = token.split(':');
  let k: Buffer | undefined;
  let rest: string[];
  if (p[0] === 'v1') {
    k = Buffer.isBuffer(key) ? key : key.legacy;
    rest = p.slice(1);
  } else if (p[0] === 'v2' && !Buffer.isBuffer(key)) {
    k = key.keys.get(p[1] ?? '');
    if (!k) throw new Error(`Encryption key ${p[1]} is not in the keyring`);
    rest = p.slice(2);
  } else throw new Error('Unsupported ciphertext');
  const [iv, tag, ct] = rest;
  if (!iv || !tag || !ct || rest.length !== 3) throw new Error('Unsupported ciphertext');
  const d = createDecipheriv('aes-256-gcm', k, Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8');
}

/** True when the ciphertext is not under the keyring's current key (input for a re-encryption job). */
export function needsReencrypt(token: string, ring: Keyring): boolean {
  const [v, kid] = token.split(':');
  return v !== 'v2' || kid !== ring.currentKid;
}

export const sha256 = (s: string | Buffer): string => createHash('sha256').update(s).digest('hex');
export const randomToken = (bytes = 32): string => randomBytes(bytes).toString('base64url');

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

// ---------- TOTP (RFC 6238, SHA-1, 30 s, 6 digits) ----------
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf: Buffer): string {
  let bits = 0,
    value = 0,
    out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(s: string): Buffer {
  const clean = s.replace(/=+$/, '').toUpperCase();
  let bits = 0,
    value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx < 0) throw new Error('Invalid base32');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function totp(secretB32: string, at = Date.now(), step = 30): string {
  const counter = Math.floor(at / 1000 / step);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac('sha1', base32Decode(secretB32)).update(msg).digest();
  const off = h[h.length - 1]! & 0xf;
  const code = ((h.readUInt32BE(off) & 0x7fffffff) % 1_000_000).toString();
  return code.padStart(6, '0');
}

/** Accepts the current code and one step either side for clock drift. */
export function verifyTotp(secretB32: string, code: string, at = Date.now()): boolean {
  return [-1, 0, 1].some((w) => safeEqual(totp(secretB32, at + w * 30_000), code));
}

export const newTotpSecret = (): string => base32Encode(randomBytes(20));
