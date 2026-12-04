import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../../platform/audit/audit.service.js';
import { ENV, type Env } from '../../platform/config/env.js';
import { Db } from '../../platform/db/db.js';
import { insertRow, lockRow, toApiAll, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { AccessService } from '../../platform/iam/access.service.js';
import { keyringFromEnv } from '../../platform/iam/crypto.js';
import type { Channel } from '../../platform/msg/messaging.service.js';
import { OrgService } from '../../platform/org/org.service.js';
import { OutboxService } from '../../platform/outbox/outbox.service.js';
import type * as S from './crm.schemas.js';
import { PiiCipher, maskEmail, maskName, maskPhone, normalizePhone } from './pii.js';

export interface CustomerRow {
  id: string;
  customer_no: string;
  phone_hash: string | null;
  phone_enc: Buffer | null;
  first_name_enc: Buffer | null;
  last_name_enc: Buffer | null;
  email_enc: Buffer | null;
  birth_date_enc: Buffer | null;
  birth_month: number | null;
  preferred_channel: 'whatsapp' | 'email';
  created_channel: 'store' | 'online';
  created_location_id: string | null;
  status: 'active' | 'merged' | 'anonymised';
  merged_into_id: string | null;
  anonymised_at: Date | null;
  created_at: Date;
  row_version: number;
}

export type ConsentSource = 'pos' | 'web' | 'import' | 'back_office';
export interface Contact {
  customerId: string;
  phone: string | null;
  email: string | null;
  firstName: string | null;
  preferredChannel: 'whatsapp' | 'email';
}

export const VIEW_PII = 'crm.customer.view_pii';

/**
 * Customers (spec §4.14, §5.17): one record per phone number (E.164, the identity key). Personal data is encrypted at
 * column level and masked unless the caller holds crm.customer.view_pii (every unmasked read is audited as
 * view_sensitive). Consent is an append-only history per channel and purpose; marketing messages are suppressed
 * without it (AC-42, registered with the messaging service as its consent checker).
 */
@Injectable()
export class CustomerService {
  readonly pii: PiiCipher;

  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(OrgService) private readonly org: OrgService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(ENV) env: Env,
  ) {
    this.pii = new PiiCipher(Buffer.from(env.DATA_ENCRYPTION_KEY, 'base64'), keyringFromEnv(env));
  }

  // ---------- lookups ----------

  async row(id: string): Promise<CustomerRow> {
    const r = await this.db.one<CustomerRow>(`SELECT * FROM crm.customer WHERE id = $1`, [id]);
    if (!r) throw AppError.notFound('Customer', id);
    return r;
  }

  async activeRow(id: string): Promise<CustomerRow> {
    const r = await this.row(id);
    if (r.status !== 'active')
      throw AppError.rule('CRM_CUSTOMER_INACTIVE', `The customer is ${r.status}`, {
        status: r.status,
        mergedIntoId: r.merged_into_id,
      });
    return r;
  }

  async findByPhone(phone: string): Promise<CustomerRow | undefined> {
    return this.db.one<CustomerRow>(
      `SELECT * FROM crm.customer WHERE phone_hash = $1 AND status = 'active'`,
      [this.pii.phoneHash(normalizePhone(phone))],
    );
  }

  /** Decrypted contact details for messaging (internal; never returned by an endpoint as such). */
  async contact(customerId: string): Promise<Contact> {
    const r = await this.row(customerId);
    return {
      customerId: r.id,
      phone: this.pii.dec(r.phone_enc),
      email: this.pii.dec(r.email_enc),
      firstName: this.pii.dec(r.first_name_enc),
      preferredChannel: r.preferred_channel,
    };
  }

  /** API view. `full` decrypts everything; otherwise phone, last name and e-mail are masked and birthday hidden. */
  view(r: CustomerRow, full: boolean) {
    const phone = this.pii.dec(r.phone_enc);
    const email = this.pii.dec(r.email_enc);
    const lastName = this.pii.dec(r.last_name_enc);
    return {
      id: r.id,
      customerNo: r.customer_no,
      phone: full ? phone : maskPhone(phone),
      firstName: this.pii.dec(r.first_name_enc),
      lastName: full ? lastName : maskName(lastName),
      email: full ? email : maskEmail(email),
      birthDate: full ? this.pii.dec(r.birth_date_enc) : null,
      preferredChannel: r.preferred_channel,
      createdChannel: r.created_channel,
      createdLocationId: r.created_location_id,
      status: r.status,
      mergedIntoId: r.merged_into_id,
      anonymisedAt: r.anonymised_at?.toISOString() ?? null,
      createdAt: r.created_at.toISOString(),
      rowVersion: r.row_version,
      piiMasked: !full,
    };
  }

  private async canSeePii(): Promise<boolean> {
    return this.access.canAnywhere(VIEW_PII);
  }

  // ---------- customers ----------

  async list(q: z.infer<typeof S.CustomerListQuery>) {
    const params: unknown[] = [];
    const where: string[] = [];
    if (q.phone) {
      params.push(this.pii.phoneHash(normalizePhone(q.phone)));
      where.push(`phone_hash = $${params.length}`);
    }
    if (q.customerNo) {
      params.push(q.customerNo);
      where.push(`customer_no = $${params.length}`);
    }
    if (q.status) {
      params.push(q.status);
      where.push(`status = $${params.length}`);
    }
    params.push(q.limit);
    const rows = await this.db.query<CustomerRow>(
      `SELECT * FROM crm.customer ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY created_at DESC LIMIT $${params.length}`,
      params,
    );
    return rows.map((r) => this.view(r, false)); // lists are always masked (§13.1)
  }

  /** Detail. Unmasked for holders of crm.customer.view_pii; that read is audited. */
  async get(id: string) {
    const r = await this.row(id);
    const full = await this.canSeePii();
    if (full)
      await this.audit.record({ action: 'view_sensitive', subjectType: 'crm.customer', subjectId: id });
    return {
      ...this.view(r, full),
      addresses: await this.addresses(id, full),
      consents: await this.currentConsents(id),
    };
  }

  async create(
    v: S.CustomerIn,
    channel: 'store' | 'online',
    source: ConsentSource,
  ): Promise<{ customer: CustomerRow; created: boolean }> {
    if (v.locationId) {
      const loc = await this.org.location(v.locationId);
      await this.access.assert('crm.customer.create', {
        legalEntityId: loc.legalEntityId,
        locationId: loc.id,
      });
    }
    return this.db.tx(async () => {
      const phone = normalizePhone(v.phone);
      if (await this.findByPhone(phone))
        throw AppError.conflict('CRM_PHONE_EXISTS', 'A customer with this phone number already exists');
      const seq = await this.db.one<{ n: string }>(`SELECT nextval('crm.customer_seq')::text AS n`);
      const row = await insertRow<CustomerRow>(this.db, 'crm.customer', {
        customerNo: `C${seq!.n.padStart(8, '0')}`,
        phoneHash: this.pii.phoneHash(phone),
        phoneEnc: this.pii.enc(phone),
        firstNameEnc: this.pii.enc(v.firstName),
        lastNameEnc: this.pii.enc(v.lastName),
        emailEnc: this.pii.enc(v.email?.toLowerCase()),
        birthDateEnc: this.pii.enc(v.birthDate),
        birthMonth: v.birthDate ? Number(v.birthDate.slice(5, 7)) : null,
        preferredChannel: v.preferredChannel ?? 'whatsapp',
        createdChannel: channel,
        createdLocationId: v.locationId ?? null,
      });
      await this.audit.record({
        action: 'create',
        subjectType: 'crm.customer',
        subjectId: row.id,
        after: { customerNo: row.customer_no, createdChannel: channel }, // no PII in the audit trail
      });
      if (v.consents.length)
        await this.recordConsents(row.id, v.consents, v.consentTextVersion, source, v.locationId);
      return { customer: row, created: true };
    });
  }

  /** Public API for POS / OMS: the customer for this phone, created when missing (with any consent captured). */
  async findOrCreateByPhone(
    v: S.CustomerIn,
    channel: 'store' | 'online',
    source: ConsentSource,
  ): Promise<{ customer: CustomerRow; created: boolean }> {
    return this.db.tx(async () => {
      const existing = await this.findByPhone(v.phone);
      if (!existing) return this.create(v, channel, source);
      // Fill blanks only; never overwrite what the customer already gave.
      const patch: Record<string, unknown> = {};
      if (v.firstName && !existing.first_name_enc) patch.firstNameEnc = this.pii.enc(v.firstName);
      if (v.lastName && !existing.last_name_enc) patch.lastNameEnc = this.pii.enc(v.lastName);
      if (v.email && !existing.email_enc) patch.emailEnc = this.pii.enc(v.email.toLowerCase());
      if (v.birthDate && !existing.birth_date_enc) {
        patch.birthDateEnc = this.pii.enc(v.birthDate);
        patch.birthMonth = Number(v.birthDate.slice(5, 7));
      }
      let row = existing;
      if (Object.keys(patch).length) {
        row = await updateRow<CustomerRow>(this.db, 'crm.customer', existing.id, patch);
        await this.audit.record({
          action: 'update',
          subjectType: 'crm.customer',
          subjectId: existing.id,
          after: { fields: Object.keys(patch) },
        });
      }
      if (v.consents.length)
        await this.recordConsents(existing.id, v.consents, v.consentTextVersion, source, v.locationId);
      return { customer: row, created: false };
    });
  }

  async update(id: string, p: S.CustomerPatch, expectedVersion?: number) {
    return this.db.tx(async () => {
      const r = await this.activeRow(id);
      const patch: Record<string, unknown> = {};
      if (p.firstName !== undefined) patch.firstNameEnc = this.pii.enc(p.firstName);
      if (p.lastName !== undefined) patch.lastNameEnc = this.pii.enc(p.lastName);
      if (p.email !== undefined) patch.emailEnc = this.pii.enc(p.email?.toLowerCase());
      if (p.birthDate !== undefined) {
        patch.birthDateEnc = this.pii.enc(p.birthDate);
        patch.birthMonth = p.birthDate ? Number(p.birthDate.slice(5, 7)) : null;
      }
      if (p.preferredChannel) patch.preferredChannel = p.preferredChannel;
      // A NULL in the patch must still be written: updateRow skips undefined only.
      const row = await updateRow<CustomerRow>(this.db, 'crm.customer', r.id, patch, expectedVersion);
      await this.audit.record({
        action: 'update',
        subjectType: 'crm.customer',
        subjectId: id,
        after: { fields: Object.keys(p) },
      });
      return this.view(row, await this.canSeePii());
    });
  }

  // ---------- addresses ----------

  async addresses(customerId: string, full: boolean) {
    const rows = await this.db.query<{
      id: string;
      type: string;
      address_enc: Buffer;
      state_code: string | null;
      country_code: string;
      is_default: boolean;
    }>(`SELECT * FROM crm.customer_address WHERE customer_id = $1 ORDER BY is_default DESC, created_at`, [
      customerId,
    ]);
    return rows.map((a) => {
      const d = JSON.parse(this.pii.dec(a.address_enc) ?? '{}') as Record<string, string | undefined>;
      return {
        id: a.id,
        type: a.type,
        line1: full ? (d.line1 ?? null) : '•••',
        line2: full ? (d.line2 ?? null) : null,
        line3: full ? (d.line3 ?? null) : null,
        city: d.city ?? null,
        postalCode: full ? (d.postalCode ?? null) : `${(d.postalCode ?? '').slice(0, 3)}•••`,
        stateCode: a.state_code,
        countryCode: a.country_code,
        isDefault: a.is_default,
      };
    });
  }

  async addAddress(customerId: string, v: S.AddressIn) {
    return this.db.tx(async () => {
      await this.activeRow(customerId);
      if (v.isDefault)
        await this.db.query(
          `UPDATE crm.customer_address SET is_default = false, updated_at = now() WHERE customer_id = $1 AND type = $2`,
          [customerId, v.type],
        );
      const row = await insertRow<{ id: string }>(this.db, 'crm.customer_address', {
        customerId,
        type: v.type,
        addressEnc: this.pii.enc(
          JSON.stringify({
            line1: v.line1,
            line2: v.line2,
            line3: v.line3,
            city: v.city,
            postalCode: v.postalCode,
          }),
        ),
        stateCode: v.stateCode ?? null,
        countryCode: v.countryCode,
        isDefault: v.isDefault,
      });
      await this.audit.record({
        action: 'create',
        subjectType: 'crm.customer_address',
        subjectId: row.id,
        after: { customerId, type: v.type },
      });
      return (await this.addresses(customerId, await this.canSeePii())).find((a) => a.id === row.id);
    });
  }

  // ---------- consent ----------

  /** Append consent rows; publishes crm.consent.changed for every (channel, purpose) whose state changed. */
  async recordConsents(
    customerId: string,
    consents: S.ConsentIn[],
    textVersion: string,
    source: ConsentSource,
    locationId?: string | null,
  ) {
    return this.db.tx(async () => {
      await this.activeRow(customerId);
      const before = await this.currentConsents(customerId);
      for (const c of consents) {
        const prev = before.find((b) => b.channel === c.channel && b.purpose === c.purpose);
        const row = await insertRow<{ id: string }>(this.db, 'crm.consent', {
          customerId,
          channel: c.channel,
          purpose: c.purpose,
          granted: c.granted,
          source,
          consentTextVersion: textVersion,
          locationId: locationId ?? null,
        });
        await this.audit.record({
          action: 'create',
          subjectType: 'crm.consent',
          subjectId: row.id,
          after: { customerId, ...c, source, textVersion },
        });
        if (prev?.granted !== c.granted)
          await this.outbox.publish('crm.consent.changed', 'crm.customer', customerId, {
            customerId,
            channel: c.channel,
            purpose: c.purpose,
            granted: c.granted,
            source,
          });
      }
      return this.currentConsents(customerId);
    });
  }

  async currentConsents(customerId: string) {
    return toApiAll<{ channel: string; purpose: string; granted: boolean; capturedAt: string }>(
      await this.db.query(
        `SELECT DISTINCT ON (channel, purpose) channel, purpose, granted, captured_at, source, consent_text_version
         FROM crm.consent WHERE customer_id = $1 ORDER BY channel, purpose, captured_at DESC, id DESC`,
        [customerId],
      ),
    );
  }

  async consentHistory(customerId: string) {
    await this.row(customerId);
    return toApiAll(
      await this.db.query(
        `SELECT * FROM crm.consent WHERE customer_id = $1 ORDER BY captured_at DESC, id DESC`,
        [customerId],
      ),
    );
  }

  /** Consent checker for MessagingService (AC-42): latest marketing consent on that channel, active customers only. */
  async hasMarketingConsent(customerId: string, channel: Channel): Promise<boolean> {
    const r = await this.db.one<{ granted: boolean }>(
      `SELECT c.granted FROM crm.consent c JOIN crm.customer cu ON cu.id = c.customer_id AND cu.status = 'active'
       WHERE c.customer_id = $1 AND c.channel = $2 AND c.purpose = 'marketing'
       ORDER BY c.captured_at DESC, c.id DESC LIMIT 1`,
      [customerId, channel],
    );
    return r?.granted === true;
  }

  // ---------- anonymisation (used by the deletion workflow) ----------

  /**
   * Remove personal data (spec §13.4): phone, name, e-mail, birthday and addresses are erased; the phone hash is
   * dropped so the number is free and no longer linkable. The record, its customer number and every transaction stay.
   */
  async anonymise(customerId: string): Promise<void> {
    const r = await lockRow<CustomerRow>(this.db, 'crm.customer', customerId, 'Customer');
    if (r.status === 'anonymised') return;
    await this.db.query(
      `UPDATE crm.customer SET phone_hash = NULL, phone_enc = NULL, first_name_enc = NULL, last_name_enc = NULL,
         email_enc = NULL, birth_date_enc = NULL, birth_month = NULL, status = 'anonymised', anonymised_at = now(),
         updated_at = now(), row_version = row_version + 1
       WHERE id = $1`,
      [customerId],
    );
    await this.db.query(`DELETE FROM crm.customer_address WHERE customer_id = $1`, [customerId]);
    await this.audit.record({
      action: 'state_change',
      subjectType: 'crm.customer',
      subjectId: customerId,
      before: { status: r.status },
      after: { status: 'anonymised' },
    });
  }
}
