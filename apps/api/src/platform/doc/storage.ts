import { createHmac } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { safeEqual } from '../iam/crypto.js';

/** Object storage port (spec §7.8). Production adapter: S3 presigned URLs. Local adapter: disk + HMAC-signed URLs. */
export interface ObjectStorage {
  presignPut(key: string, ttlSeconds: number): string;
  presignGet(key: string, ttlSeconds: number): string;
  put(key: string, data: Buffer): Promise<void>;
  get(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
}

export const OBJECT_STORAGE = Symbol('OBJECT_STORAGE');

export class LocalDiskStorage implements ObjectStorage {
  private readonly root: string;
  constructor(
    root: string,
    private readonly baseUrl: string,
    private readonly secret: string,
  ) {
    this.root = resolve(root);
  }

  sign(op: 'put' | 'get', key: string, exp: number): string {
    return createHmac('sha256', this.secret).update(`${op}:${key}:${exp}`).digest('base64url');
  }

  private url(op: 'put' | 'get', key: string, ttl: number) {
    const exp = Math.floor(Date.now() / 1000) + ttl;
    const q = new URLSearchParams({ key, exp: String(exp), sig: this.sign(op, key, exp) });
    return `${this.baseUrl}/api/v1/files/blob?op=${op}&${q.toString()}`;
  }

  verify(op: 'put' | 'get', key: string, exp: number, sig: string): boolean {
    return exp >= Math.floor(Date.now() / 1000) && safeEqual(this.sign(op, key, exp), sig);
  }

  presignPut(key: string, ttl: number) {
    return this.url('put', key, ttl);
  }
  presignGet(key: string, ttl: number) {
    return this.url('get', key, ttl);
  }
  private path(key: string) {
    const p = resolve(join(this.root, key));
    if (!p.startsWith(this.root + sep)) throw new Error('Invalid storage key');
    return p;
  }
  async put(key: string, data: Buffer) {
    const p = this.path(key);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, data);
  }
  get(key: string) {
    return readFile(this.path(key));
  }
  async delete(key: string) {
    await rm(this.path(key), { force: true });
  }
}
