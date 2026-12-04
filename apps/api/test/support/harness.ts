import type { INestApplication } from '@nestjs/common';
import { uuidv7 } from '@enzi/domain-kernel';
import request from 'supertest';
import { createApp } from '../../src/bootstrap.js';
import { AuthService } from '../../src/platform/iam/auth.service.js';
import { Db } from '../../src/platform/db/db.js';
import { OutboxDispatcher } from '../../src/platform/outbox/dispatcher.js';
import { Scheduler } from '../../src/platform/jobs/scheduler.js';

export const PASSWORD = 'Correct-Horse-Battery-9';
export const uniq = (p = '') => `${p}${uuidv7().replace(/-/g, '').slice(-8).toUpperCase()}`;

export interface Fixture {
  legalEntities: { sg: string; in: string; third: string };
  gstin: string;
  locations: { wh: string; mum: string; del: string };
}

/** Boots the real app against the test database, with helpers to create users with scoped roles. */
export class Harness {
  app!: INestApplication;
  db!: Db;
  private hashed: string | undefined;

  async start(): Promise<this> {
    this.app = await createApp({ startWorker: false });
    await this.app.init();
    this.db = this.app.get(Db);
    return this;
  }

  async stop() {
    await this.app?.close();
  }

  http() {
    return request(this.app.getHttpServer());
  }

  /** Create an active user holding the given roles; returns the user id and a bearer token. */
  async user(
    roles: { role: string; scopeType?: 'global' | 'legal_entity' | 'location'; scopeId?: string }[],
    opts: { mfa?: boolean } = {},
  ) {
    this.hashed ??= await this.app.get(AuthService).hashPassword(PASSWORD);
    const id = uuidv7();
    const email = `${uniq('u')}@test.enzi`.toLowerCase();
    await this.db.query(
      `INSERT INTO iam."user" (id, email, display_name, password_hash, status, mfa_required) VALUES ($1,$2,$3,$4,'active',$5)`,
      [id, email, email, this.hashed, opts.mfa ?? false],
    );
    for (const r of roles) {
      await this.db.query(
        `INSERT INTO iam.role_assignment (id, user_id, role_id, scope_type, scope_id)
         SELECT $1, $2, id, $4, $5 FROM iam.role WHERE code = $3`,
        [uuidv7(), id, r.role, r.scopeType ?? 'global', r.scopeId ?? null],
      );
    }
    const res = await this.http().post('/api/v1/auth/login').send({ email, password: PASSWORD });
    if (res.status !== 200) throw new Error(`login failed: ${res.status} ${JSON.stringify(res.body)}`);
    return {
      id,
      email,
      token: res.body.accessToken as string,
      auth: { Authorization: `Bearer ${res.body.accessToken}` },
    };
  }

  /**
   * Deliver every event published so far. Test files run in parallel against one database, and the dispatcher skips
   * rows another process has locked, so keep draining until nothing from before this call is still in flight.
   */
  async drainEvents() {
    const t0 = (await this.db.one<{ t: Date }>(`SELECT clock_timestamp() AS t`))!.t;
    for (let i = 0; i < 100; i++) {
      await this.app.get(OutboxDispatcher).drain();
      const busy = await this.db.one(
        `SELECT 1 FROM intg.outbox_event e WHERE e.occurred_at <= $1
           AND (e.published_at IS NULL OR EXISTS (SELECT 1 FROM intg.event_delivery d
                WHERE d.event_id = e.id AND d.status = 'pending' AND d.next_attempt_at <= now()))
         LIMIT 1`,
        [t0],
      );
      if (!busy) return;
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  runJob(code: string) {
    return this.app.get(Scheduler).runNow(code);
  }

  /**
   * Organisation fixture: SG (no stock), IN (stock), a third entity; GSTIN; warehouse and two stores; open fiscal
   * years for 2026 and 2027 and number series for common documents. Codes are unique per call.
   */
  async org(): Promise<Fixture> {
    const s = uniq();
    const le = async (code: string, country: string, cur: string, tz: string, holds: boolean) => {
      const id = uuidv7();
      await this.db.query(
        `INSERT INTO org.legal_entity (id, code, name, country_code, functional_currency, timezone, holds_stock) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [id, `${code}${s.slice(-6)}`, `${code} ${s}`, country, cur, tz, holds],
      );
      return id;
    };
    const sg = await le('SG', 'SG', 'SGD', 'Asia/Singapore', false);
    const inE = await le('IN', 'IN', 'INR', 'Asia/Kolkata', true);
    const third = await le('TH', 'IN', 'INR', 'Asia/Kolkata', true);
    const pan = `AB${String.fromCharCode(65 + (Number.parseInt(s.slice(-2), 16) % 26))}DE${String(Math.floor(Math.random() * 9000) + 1000)}F`;
    const gstin = `27${pan}1Z${String.fromCharCode(65 + Math.floor(Math.random() * 26))}`;
    const taxId = uuidv7();
    await this.db.query(
      `INSERT INTO org.tax_registration (id, legal_entity_id, tax_type, registration_no, state_code) VALUES ($1,$2,'IN_GST',$3,'27')`,
      [taxId, inE, gstin],
    );
    const loc = async (code: string, type: string, city: string, sellable: boolean, online = false) => {
      const id = uuidv7();
      await this.db.query(
        `INSERT INTO org.location (id, code, name, type, legal_entity_id, tax_registration_id, city, state_code, country_code, is_sellable, is_online_fulfilment)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'27','IN',$8,$9)`,
        [id, `${code}-${s}`, `${code} ${s}`, type, inE, taxId, city, sellable, online],
      );
      return id;
    };
    const wh = await loc('WH', 'warehouse', 'Bhiwandi', false, true);
    const mum = await loc('ST-MUM', 'store', 'Mumbai', true);
    const del = await loc('ST-DEL', 'store', 'Delhi', true);
    for (const [id, fyStart, fy] of [
      [sg, '2026-01-01', '2026'],
      [sg, '2027-01-01', '2027'],
      [inE, '2026-04-01', '2026-27'],
      [inE, '2025-04-01', '2025-26'],
      [inE, '2027-04-01', '2027-28'],
      [third, '2026-04-01', '2026-27'],
    ] as const) {
      for (let m = 0; m < 12; m++) {
        const start = new Date(`${fyStart}T00:00:00Z`);
        const a = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + m, 1));
        const b = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + m + 1, 0));
        await this.db.query(
          `INSERT INTO org.fiscal_period (id, legal_entity_id, fiscal_year, period_no, start_date, end_date) VALUES ($1,$2,$3,$4,$5,$6)`,
          [uuidv7(), id, fy, m + 1, a.toISOString().slice(0, 10), b.toISOString().slice(0, 10)],
        );
      }
    }
    return { legalEntities: { sg, in: inE, third }, gstin, locations: { wh, mum, del } };
  }

  /** Number series for a document type in every fixture fiscal year of an entity. */
  async series(
    docType: string,
    legalEntityId: string,
    prefix: string,
    opts: { gapFree?: boolean; taxRegistrationId?: string; locationId?: string } = {},
  ) {
    const years = await this.db.query<{ fiscal_year: string }>(
      `SELECT DISTINCT fiscal_year FROM org.fiscal_period WHERE legal_entity_id = $1`,
      [legalEntityId],
    );
    for (const y of years) {
      await this.db.query(
        `INSERT INTO org.number_series (id, doc_type, legal_entity_id, tax_registration_id, location_id, fiscal_year, prefix, gap_free)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
        [
          uuidv7(),
          docType,
          legalEntityId,
          opts.taxRegistrationId ?? null,
          opts.locationId ?? null,
          y.fiscal_year,
          `${prefix}${y.fiscal_year.slice(2, 4)}-`,
          opts.gapFree ?? false,
        ],
      );
    }
  }
}
