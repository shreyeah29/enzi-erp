import { createHmac } from 'node:crypto';
import { decrypt, encrypt, type KeyMaterial } from '../../platform/iam/crypto.js';

/** 10-digit Indian mobiles become +91… [ASM primary market India]; E.164 input is kept. */
export function normalizePhone(p: string): string {
  const s = p.replace(/[\s-]/g, '');
  return /^[6-9]\d{9}$/.test(s) ? `+91${s}` : s;
}

/** List masking (spec §13.1): `+91 98•••••210`. */
export function maskPhone(p: string | null): string | null {
  if (!p) return p;
  if (p.startsWith('+91') && p.length === 13) return `+91 ${p.slice(3, 5)}•••••${p.slice(-3)}`;
  return p.length <= 6 ? '•'.repeat(p.length) : `${p.slice(0, 3)}${'•'.repeat(p.length - 6)}${p.slice(-3)}`;
}

export function maskEmail(e: string | null): string | null {
  if (!e) return e;
  const [u, d] = e.split('@');
  return `${(u ?? '').slice(0, 1)}•••@${d ?? ''}`;
}

export function maskName(n: string | null): string | null {
  if (!n) return n;
  return `${n.slice(0, 1)}•••`;
}

/**
 * Column-level protection of customer PII. Values are AES-256-GCM ciphertext (`*_enc` bytea, §13.3); the phone is also
 * kept as a keyed HMAC so it can be looked up and kept unique without storing it in clear.
 */
export class PiiCipher {
  private readonly hmacKey: Buffer;

  /** `key` roots the blind index (stable across key rotation); `ring` encrypts (M10). */
  constructor(
    key: Buffer,
    private readonly ring: KeyMaterial = key,
  ) {
    this.hmacKey = createHmac('sha256', key).update('crm.customer.phone_hash').digest();
  }

  phoneHash(phoneE164: string): string {
    return createHmac('sha256', this.hmacKey).update(phoneE164).digest('hex');
  }

  enc(v: string | null | undefined): Buffer | null {
    return v === null || v === undefined || v === '' ? null : Buffer.from(encrypt(v, this.ring), 'utf8');
  }

  dec(v: Buffer | null | undefined): string | null {
    return v ? decrypt(v.toString('utf8'), this.ring) : null;
  }
}
