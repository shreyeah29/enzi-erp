import { Inject, Injectable, Logger } from '@nestjs/common';
import { ENV, type Env } from '../config/env.js';
import { Db } from '../db/db.js';
import { decrypt, encrypt, type Keyring, keyringFromEnv, needsReencrypt } from './crypto.js';

/** RESTRICTED ciphertext columns of one table (spec §13.3). Each module registers its own in onModuleInit. */
export interface EncryptedColumns {
  /** Schema-qualified table, e.g. `crm.customer` or `iam."user"`. */
  table: string;
  /** uuid primary key column (default `id`); rows are visited in key order. */
  idColumn?: string;
  columns: string[];
  /** `bytea` columns hold the UTF-8 bytes of the token (`*_enc` bytea); `text` columns hold the token itself. */
  storage: 'bytea' | 'text';
}

export interface ReencryptResult {
  currentKid: string;
  tables: Record<string, { scanned: number; reencrypted: number; failed: number }>;
}

const IDENT = /^[a-z_][a-z0-9_]*$/;
const TABLE = /^[a-z_][a-z0-9_]*\.("?)[a-z_][a-z0-9_]*\1$/;

/**
 * Key rotation for RESTRICTED columns (spec §13.3, SECURITY_REVIEW M10). Modules register their encrypted columns
 * here (the platform never imports modules); the `plt.reencrypt` job re-encrypts every value that is not under the
 * keyring's current key id (legacy v1 tokens and v2 tokens of retired keys), in batches of `batchSize` rows, one
 * transaction per batch with `FOR UPDATE SKIP LOCKED`. Rows are visited once per run in key order, so a value that
 * cannot be decrypted (a key missing from the ring) is counted as failed and left as it is, without blocking the run.
 * The session flag `enzi.reencrypt` lets insert-only tables accept the ciphertext-only update (0029).
 */
@Injectable()
export class ReencryptService {
  private readonly log = new Logger('Reencrypt');
  private readonly sets = new Map<string, EncryptedColumns>();
  private readonly ring: Keyring;

  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(ENV) env: Env,
  ) {
    this.ring = keyringFromEnv(env);
  }

  register(set: EncryptedColumns): void {
    if (!TABLE.test(set.table)) throw new Error(`Invalid table ${set.table}`);
    for (const c of [set.idColumn ?? 'id', ...set.columns])
      if (!IDENT.test(c)) throw new Error(`Invalid column ${c} on ${set.table}`);
    if (!set.columns.length) throw new Error(`No columns for ${set.table}`);
    if (this.sets.has(set.table)) throw new Error(`Encrypted columns of ${set.table} are already registered`);
    this.sets.set(set.table, { ...set, columns: [...set.columns] });
  }

  registered(): EncryptedColumns[] {
    return [...this.sets.values()];
  }

  /**
   * Re-encrypt everything not under the current key. `ring` overrides the environment's keyring (tests); `tables` and
   * `ids` (primary keys) narrow the run to particular rows.
   */
  async run(
    opts: { batchSize?: number; ring?: Keyring; tables?: string[]; ids?: string[] } = {},
  ): Promise<ReencryptResult> {
    const ring = opts.ring ?? this.ring;
    const batch = opts.batchSize ?? 500;
    const out: ReencryptResult = { currentKid: ring.currentKid, tables: {} };
    for (const set of this.sets.values()) {
      if (opts.tables && !opts.tables.includes(set.table)) continue;
      out.tables[set.table] = await this.runTable(set, ring, batch, opts.ids ?? null);
    }
    return out;
  }

  private async runTable(set: EncryptedColumns, ring: Keyring, batch: number, ids: string[] | null) {
    const id = set.idColumn ?? 'id';
    const text = (c: string) => (set.storage === 'bytea' ? `convert_from(${c}, 'UTF8')` : c);
    const prefix = `v2:${ring.currentKid}:`;
    const stale = set.columns
      .map((c) => `(${c} IS NOT NULL AND left(${text(c)}, length($1)) <> $1)`)
      .join(' OR ');
    const stats = { scanned: 0, reencrypted: 0, failed: 0 };
    let after = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const rows = await this.db.tx(async () => {
        await this.db.query(`SELECT set_config('enzi.reencrypt', 'on', true)`);
        const found = await this.db.query<Record<string, string | null>>(
          `SELECT ${id}::text AS __id, ${set.columns.map((c) => `${text(c)} AS ${c}`).join(', ')}
           FROM ${set.table} WHERE ${id} > $2::uuid AND ($4::uuid[] IS NULL OR ${id} = ANY($4::uuid[])) AND (${stale})
           ORDER BY ${id} LIMIT $3 FOR UPDATE SKIP LOCKED`,
          [prefix, after, batch, ids],
        );
        for (const r of found) {
          stats.scanned++;
          const next: (string | Buffer)[] = [];
          try {
            for (const c of set.columns) {
              const token = r[c];
              const fresh =
                token && needsReencrypt(token, ring) ? encrypt(decrypt(token, ring), ring) : token;
              next.push(
                fresh === null || fresh === undefined
                  ? (null as unknown as string)
                  : set.storage === 'bytea'
                    ? Buffer.from(fresh, 'utf8')
                    : fresh,
              );
            }
          } catch (e) {
            stats.failed++;
            this.log.warn(`${set.table} ${r.__id}: ${e instanceof Error ? e.message : e}`);
            continue;
          }
          await this.db.query(
            `UPDATE ${set.table} SET ${set.columns.map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE ${id} = $1`,
            [r.__id, ...next],
          );
          stats.reencrypted++;
        }
        return found;
      });
      if (rows.length) after = rows[rows.length - 1]!.__id!;
      if (rows.length < batch) break;
    }
    return stats;
  }
}
