// Suppliers already trading with ENZI, captured as `legacy_capture` [OD-46] through
// POST /admin/src/suppliers/legacy-capture. Bank details are RESTRICTED: they are sent once to
// PUT /admin/src/suppliers/:id/bank-account (stored encrypted, pending verification) and verified by the designated
// approver through the SUPPLIER_BANK_CHANGE approval (Finance Controller role; requester ≠ verifier). Bank numbers are
// never written to the error report or the load log (masked to the last four characters).
import { code, errs, oneOf } from '../lib/checks.mjs';

const TYPES = [
  'factory',
  'mill',
  'trim_supplier',
  'forwarder',
  'carrier',
  'customs_broker',
  'courier',
  'service',
];
const BANK = ['bank_name', 'bank_account_no', 'bank_currency'];

export default {
  entity: 'suppliers',
  file: 'suppliers.csv',
  headers: [
    'supplier_code',
    'legal_name',
    'supplier_type',
    'country_code',
    'currency',
    'payment_term_code',
    'tax_id',
    'default_incoterm',
    'email',
    'status',
    'bank_name',
    'bank_account_name',
    'bank_account_no',
    'bank_swift_bic',
    'bank_iban',
    'bank_currency',
  ],
  required: ['supplier_code', 'legal_name', 'supplier_type', 'country_code', 'currency', 'status'],
  restricted: ['bank_account_no', 'bank_iban'],
  key: (d) => d.supplier_code,

  async validate(u, ctx) {
    if (u.records.length > 1) return [`supplier ${u.key} appears on more than one row`];
    const d = u.records[0].data;
    const hasBank = BANK.some((f) => d[f]) || d.bank_iban || d.bank_swift_bic || d.bank_account_name;
    return errs(
      code(d.supplier_code, 'supplier_code', 20),
      d.legal_name.length > 200 ? 'legal_name is longer than 200' : null,
      oneOf(d.supplier_type, 'supplier_type', TYPES),
      /^[A-Z]{2}$/.test(d.country_code) ? null : 'country_code must be 2 upper-case letters',
      /^[A-Z]{3}$/.test(d.currency) ? null : 'currency must be 3 upper-case letters',
      oneOf(d.status, 'status', ['prospect', 'approved']),
      d.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(d.email) ? `email "${d.email}" is not valid` : null,
      d.payment_term_code && !(await ctx.paymentTerm(d.payment_term_code))
        ? `payment_term_code ${d.payment_term_code} does not exist`
        : null,
      hasBank ? BANK.filter((f) => !d[f]).map((f) => `${f} is required with bank details`) : null,
      d.bank_account_no && !/^[A-Za-z0-9 -]{4,40}$/.test(d.bank_account_no)
        ? 'bank_account_no must be 4 to 40 letters, digits, spaces or hyphens'
        : null,
      d.bank_swift_bic && !/^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$/.test(d.bank_swift_bic)
        ? 'bank_swift_bic is not a valid BIC'
        : null,
      d.bank_iban && !/^[A-Z]{2}[0-9]{2}[A-Z0-9 ]{8,34}$/.test(d.bank_iban) ? 'bank_iban is not valid' : null,
      d.bank_currency && !/^[A-Z]{3}$/.test(d.bank_currency)
        ? 'bank_currency must be 3 upper-case letters'
        : null,
    );
  },

  async status(u, ctx) {
    const d = u.records[0].data;
    const s = await ctx.supplier(d.supplier_code);
    if (!s) return 'new';
    if (d.status === 'approved' && s.status === 'prospect') return 'partial';
    if (d.bank_account_no) {
      const bank = await ctx.maker.get(`/admin/src/suppliers/${s.id}/bank-account`);
      if (!bank.active) return 'partial';
    }
    return 'loaded';
  },

  register(u, ctx) {
    ctx.pending.supplier.add(u.key);
  },

  async load(u, ctx) {
    const d = u.records[0].data;
    let s = await ctx.supplier(d.supplier_code);
    if (!s) {
      const term = d.payment_term_code ? await ctx.paymentTerm(d.payment_term_code) : null;
      s = await ctx.maker.post('/admin/src/suppliers/legacy-capture', {
        supplierCode: d.supplier_code,
        legalName: d.legal_name,
        supplierType: d.supplier_type,
        countryCode: d.country_code,
        currency: d.currency,
        ...(term ? { paymentTermId: term.id } : {}),
        ...(d.tax_id ? { taxId: d.tax_id } : {}),
        ...(d.default_incoterm ? { defaultIncoterm: d.default_incoterm } : {}),
        ...(d.email ? { email: d.email } : {}),
      });
      ctx.forget(`sup:${d.supplier_code}`);
    }
    if (d.status === 'approved' && s.status === 'prospect') {
      s = await ctx.maker.patch(`/admin/src/suppliers/${s.id}`, { status: 'approved' });
      ctx.forget(`sup:${d.supplier_code}`);
    }
    let approval = 'none';
    if (d.bank_account_no) {
      const bank = await ctx.maker.get(`/admin/src/suppliers/${s.id}/bank-account`);
      let pending = bank.pending;
      if (!bank.active && !pending) {
        pending = await ctx.maker.put(`/admin/src/suppliers/${s.id}/bank-account`, {
          bankName: d.bank_name,
          ...(d.bank_account_name ? { accountName: d.bank_account_name } : {}),
          accountNo: d.bank_account_no,
          ...(d.bank_swift_bic ? { swiftBic: d.bank_swift_bic } : {}),
          ...(d.bank_iban ? { iban: d.bank_iban } : {}),
          currency: d.bank_currency,
        });
      }
      if (!bank.active && pending) {
        const me = await ctx.maker.whoami();
        // Resume only a change this loader raised; a change someone else entered is theirs to get verified.
        approval =
          pending.requestedBy && pending.requestedBy !== me.id
            ? 'pending_other_requester'
            : await ctx.approve(pending.approvalRequestId, `bank details of supplier ${d.supplier_code}`);
      } else approval = 'already_active';
    }
    return { supplierId: s.id, approval };
  },
};
