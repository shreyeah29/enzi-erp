import { Inject, Injectable } from '@nestjs/common';
import { Decimal } from '@enzi/domain-kernel';
import type { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { Db } from '../db/db.js';
import { getRow, insertRow, toApi, toApiAll, updateRow } from '../db/sql.js';
import { AppError } from '../errors/app-error.js';
import type * as S from './org.schemas.js';

export interface LocationInfo {
  id: string;
  code: string;
  type: string;
  legalEntityId: string;
  taxRegistrationId: string | null;
  stateCode: string | null;
  isSellable: boolean;
  isOnlineFulfilment: boolean;
  status: string;
}
export interface LegalEntityInfo {
  id: string;
  code: string;
  functionalCurrency: string;
  countryCode: string;
  holdsStock: boolean;
  timezone: string;
}

/** Organisation master data (spec §4.1 org, §5.4.2). Other modules read it through this service. */
@Injectable()
export class OrgService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  // ---------- legal entities ----------
  listLegalEntities() {
    return this.db.query(`SELECT * FROM org.legal_entity ORDER BY code`).then(toApiAll);
  }

  async createLegalEntity(v: z.infer<typeof S.LegalEntityIn>) {
    return this.db.tx(async () => {
      const row = await insertRow(this.db, 'org.legal_entity', v);
      await this.audit.record({
        action: 'create',
        subjectType: 'org.legal_entity',
        subjectId: row.id as string,
        after: row,
      });
      return toApi(row);
    });
  }

  async updateLegalEntity(id: string, v: z.infer<typeof S.LegalEntityPatch>, version?: number) {
    return this.db.tx(async () => {
      const before = await getRow(this.db, 'org.legal_entity', id, 'Legal entity');
      const row = await updateRow(this.db, 'org.legal_entity', id, v, version);
      await this.audit.record({
        action: 'update',
        subjectType: 'org.legal_entity',
        subjectId: id,
        before,
        after: row,
      });
      return toApi(row);
    });
  }

  async legalEntity(id: string): Promise<LegalEntityInfo> {
    const r = await this.db.one(`SELECT * FROM org.legal_entity WHERE id = $1`, [id]);
    if (!r) throw AppError.notFound('Legal entity', id);
    return toApi<LegalEntityInfo>(r);
  }

  async legalEntityByCode(code: string): Promise<LegalEntityInfo> {
    const r = await this.db.one(`SELECT * FROM org.legal_entity WHERE code = $1`, [code]);
    if (!r) throw AppError.notFound('Legal entity', code);
    return toApi<LegalEntityInfo>(r);
  }

  // ---------- tax registrations ----------
  listTaxRegistrations(legalEntityId?: string) {
    return this.db
      .query(
        `SELECT * FROM org.tax_registration WHERE ($1::uuid IS NULL OR legal_entity_id = $1) ORDER BY registration_no`,
        [legalEntityId ?? null],
      )
      .then(toApiAll);
  }

  async createTaxRegistration(v: z.infer<typeof S.TaxRegistrationIn>) {
    if (v.taxType === 'IN_GST') {
      if (!/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(v.registrationNo)) {
        throw AppError.rule('GSTIN_INVALID', 'GSTIN format is invalid');
      }
      const state = v.stateCode ?? v.registrationNo.slice(0, 2);
      if (state !== v.registrationNo.slice(0, 2))
        throw AppError.rule('GSTIN_STATE_MISMATCH', 'GSTIN state code does not match');
      v = { ...v, stateCode: state };
    }
    return this.db.tx(async () => {
      const row = await insertRow(this.db, 'org.tax_registration', v);
      await this.audit.record({
        action: 'create',
        subjectType: 'org.tax_registration',
        subjectId: row.id as string,
        after: row,
      });
      return toApi(row);
    });
  }

  // ---------- locations ----------
  listLocations(filter: { type?: string; legalEntityId?: string } = {}) {
    return this.db
      .query(
        `SELECT * FROM org.location WHERE ($1::text IS NULL OR type = $1) AND ($2::uuid IS NULL OR legal_entity_id = $2) ORDER BY code`,
        [filter.type ?? null, filter.legalEntityId ?? null],
      )
      .then(toApiAll);
  }

  async createLocation(v: z.infer<typeof S.LocationIn>) {
    const le = await this.legalEntity(v.legalEntityId);
    if ((v.type === 'warehouse' || v.type === 'store') && le.countryCode === 'IN' && !v.taxRegistrationId) {
      throw AppError.rule('LOCATION_GSTIN_REQUIRED', 'Indian warehouses and stores need a GST registration');
    }
    if (v.type === 'store' && !v.city) throw AppError.rule('LOCATION_CITY_REQUIRED', 'Stores need a city');
    return this.db.tx(async () => {
      const row = await insertRow(this.db, 'org.location', {
        ...v,
        isSellable: v.isSellable ?? v.type === 'store',
      });
      await this.audit.record({
        action: 'create',
        subjectType: 'org.location',
        subjectId: row.id as string,
        after: row,
      });
      return toApi(row);
    });
  }

  async updateLocation(id: string, v: z.infer<typeof S.LocationPatch>, version?: number) {
    return this.db.tx(async () => {
      const before = await getRow(this.db, 'org.location', id, 'Location');
      const row = await updateRow(this.db, 'org.location', id, v, version);
      await this.audit.record({
        action: 'update',
        subjectType: 'org.location',
        subjectId: id,
        before,
        after: row,
      });
      return toApi(row);
    });
  }

  async location(id: string): Promise<LocationInfo> {
    const r = await this.db.one(`SELECT * FROM org.location WHERE id = $1`, [id]);
    if (!r) throw AppError.notFound('Location', id);
    return toApi<LocationInfo>(r);
  }

  async locationByCode(code: string): Promise<LocationInfo> {
    const r = await this.db.one(`SELECT * FROM org.location WHERE code = $1`, [code]);
    if (!r) throw AppError.notFound('Location', code);
    return toApi<LocationInfo>(r);
  }

  // ---------- currencies and FX ----------
  listCurrencies() {
    return this.db.query(`SELECT * FROM org.currency ORDER BY code`).then(toApiAll);
  }

  listFxRates(q: { from?: string; to?: string; dateFrom?: string }) {
    return this.db
      .query(
        `SELECT * FROM org.fx_rate WHERE ($1::text IS NULL OR from_currency = $1) AND ($2::text IS NULL OR to_currency = $2)
           AND ($3::date IS NULL OR rate_date >= $3) ORDER BY rate_date DESC, from_currency LIMIT 500`,
        [q.from ?? null, q.to ?? null, q.dateFrom ?? null],
      )
      .then(toApiAll);
  }

  async recordFxRate(v: z.infer<typeof S.FxRateIn>) {
    if (v.fromCurrency === v.toCurrency)
      throw AppError.rule('FX_SAME_CURRENCY', 'From and to currency must differ');
    return this.db.tx(async () => {
      const row = await insertRow(this.db, 'org.fx_rate', { ...v, rate: String(v.rate) });
      await this.audit.record({
        action: 'create',
        subjectType: 'org.fx_rate',
        subjectId: row.id as string,
        after: row,
      });
      return toApi(row);
    });
  }

  /**
   * The rate in force on a date: the latest rate on or before it, direct or inverse (spec §5.4.2: payment-date and
   * claim-date conversion). Throws FX_RATE_MISSING when none exists.
   */
  async fxRate(
    from: string,
    to: string,
    onDate: string,
    rateType: 'reference' | 'bank_actual' | 'customs' = 'reference',
  ): Promise<Decimal> {
    if (from === to) return Decimal.of(1);
    const r = await this.db.one<{ rate: string; inverse: boolean }>(
      `SELECT rate, inverse FROM (
         SELECT rate, false AS inverse, rate_date FROM org.fx_rate WHERE from_currency = $1 AND to_currency = $2 AND rate_type = $4 AND rate_date <= $3
         UNION ALL
         SELECT rate, true AS inverse, rate_date FROM org.fx_rate WHERE from_currency = $2 AND to_currency = $1 AND rate_type = $4 AND rate_date <= $3
       ) x ORDER BY rate_date DESC, inverse LIMIT 1`,
      [from, to, onDate, rateType],
    );
    if (!r)
      throw AppError.rule('FX_RATE_MISSING', `No ${rateType} FX rate ${from}->${to} on or before ${onDate}`, {
        from,
        to,
        onDate,
      });
    return r.inverse ? Decimal.of(1).div(r.rate) : Decimal.of(r.rate);
  }

  // ---------- UOM ----------
  listUoms() {
    return this.db.query(`SELECT * FROM org.uom ORDER BY dimension, code`).then(toApiAll);
  }

  listUomConversions(materialId?: string) {
    return this.db
      .query(
        `SELECT * FROM org.uom_conversion WHERE material_id IS NOT DISTINCT FROM $1 OR ($1::uuid IS NOT NULL AND material_id IS NULL) ORDER BY from_uom, to_uom`,
        [materialId ?? null],
      )
      .then(toApiAll);
  }

  async upsertUomConversion(v: z.infer<typeof S.UomConversionIn>) {
    return this.db.tx(async () => {
      const existing = await this.db.one<{ id: string }>(
        `SELECT id FROM org.uom_conversion WHERE material_id IS NOT DISTINCT FROM $1 AND from_uom = $2 AND to_uom = $3`,
        [v.materialId ?? null, v.fromUom, v.toUom],
      );
      const row = existing
        ? await updateRow(this.db, 'org.uom_conversion', existing.id, { factor: String(v.factor) })
        : await insertRow(this.db, 'org.uom_conversion', { ...v, factor: String(v.factor) });
      await this.audit.record({
        action: existing ? 'update' : 'create',
        subjectType: 'org.uom_conversion',
        subjectId: row.id as string,
        after: row,
      });
      return toApi(row);
    });
  }

  /**
   * Convert a quantity between UOMs: material-specific factor first, then global, then the inverse of either
   * (spec AC-10: metres -> kilograms -> rolls by material-specific factors).
   */
  async convertQty(
    qty: Decimal | string,
    fromUom: string,
    toUom: string,
    materialId?: string | null,
  ): Promise<Decimal> {
    const q = Decimal.of(qty);
    if (fromUom === toUom) return q;
    const r = await this.db.one<{ factor: string; inverse: boolean }>(
      `SELECT factor, inverse FROM (
         SELECT factor, false AS inverse, (material_id IS NULL) AS is_global FROM org.uom_conversion
          WHERE from_uom = $1 AND to_uom = $2 AND (material_id = $3 OR material_id IS NULL)
         UNION ALL
         SELECT factor, true AS inverse, (material_id IS NULL) AS is_global FROM org.uom_conversion
          WHERE from_uom = $2 AND to_uom = $1 AND (material_id = $3 OR material_id IS NULL)
       ) x ORDER BY is_global, inverse LIMIT 1`,
      [fromUom, toUom, materialId ?? null],
    );
    if (!r)
      throw AppError.rule('UOM_CONVERSION_MISSING', `No conversion from ${fromUom} to ${toUom}`, {
        fromUom,
        toUom,
        materialId,
      });
    return r.inverse ? q.div(r.factor) : q.mul(r.factor);
  }

  // ---------- reason codes ----------
  listReasonCodes(domain?: string) {
    return this.db
      .query(
        `SELECT * FROM org.reason_code WHERE ($1::text IS NULL OR domain = $1) AND status = 'active' ORDER BY domain, code`,
        [domain ?? null],
      )
      .then(toApiAll);
  }

  async createReasonCode(v: z.infer<typeof S.ReasonCodeIn>) {
    return this.db.tx(async () => {
      const row = await insertRow(this.db, 'org.reason_code', v);
      await this.audit.record({
        action: 'create',
        subjectType: 'org.reason_code',
        subjectId: row.id as string,
        after: row,
      });
      return toApi(row);
    });
  }

  /** Validates a reason code for a domain and that a note is given when required. Returns its id. */
  async assertReason(domain: string, code: string, note?: string | null): Promise<string> {
    const r = await this.db.one<{ id: string; requires_note: boolean }>(
      `SELECT id, requires_note FROM org.reason_code WHERE domain = $1 AND code = $2 AND status = 'active'`,
      [domain, code],
    );
    if (!r) throw AppError.rule('REASON_CODE_INVALID', `Unknown ${domain} reason ${code}`);
    if (r.requires_note && !note?.trim())
      throw AppError.rule('REASON_NOTE_REQUIRED', `Reason ${code} needs a note`);
    return r.id;
  }
}
