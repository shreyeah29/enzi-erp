// Shared state for one cut-over run: cached master-data lookups (all read through the API), the keys that earlier
// files of a dry run would create, and the approval step done by the designated cut-over approver.
import { q } from './api.mjs';

export class Context {
  /**
   * @param {object} o
   * @param {import('./api.mjs').Api} o.maker  the CUTOVER_LOADER account: creates, proposes, requests
   * @param {import('./api.mjs').Api | null} o.approver  the designated cut-over approver (a different person)
   * @param {boolean} o.apply  false = dry run (validate and plan only, no writes)
   * @param {(event: object) => void} o.log
   */
  constructor({ maker, approver, apply, log }) {
    this.maker = maker;
    this.approver = approver;
    this.apply = apply;
    this.log = log;
    this.cache = new Map();
    /** Keys that a dry run of an earlier file would create, so later files validate against them. */
    this.pending = {
      hsn: new Set(),
      supplier: new Set(),
      scale: new Map(), // code -> size codes
      colour: new Set(),
      style: new Map(), // style code -> { scale, colours:Set }
    };
  }

  async cached(key, fn) {
    if (!this.cache.has(key)) this.cache.set(key, await fn());
    return this.cache.get(key);
  }
  forget(prefix) {
    for (const k of [...this.cache.keys()]) if (k.startsWith(prefix)) this.cache.delete(k);
  }

  // ---------- organisation ----------
  async legalEntity(code) {
    const all = await this.cached('le', () => this.maker.get('/admin/legal-entities'));
    return all.find((e) => e.code === code) ?? null;
  }
  async location(code) {
    const all = await this.cached('loc', () => this.maker.get('/admin/locations'));
    return all.find((l) => l.code === code) ?? null;
  }
  async bins(locationId) {
    return this.cached(`bins:${locationId}`, () => this.maker.get(`/admin/inv/bins${q({ locationId })}`));
  }
  async reasonCode(domain, code) {
    const all = await this.cached(`rc:${domain}`, () =>
      this.maker.get(`/admin/reason-codes${q({ domain })}`),
    );
    return all.find((r) => r.code === code) ?? null;
  }

  // ---------- tax ----------
  async hsn(code) {
    const all = await this.cached('hsn', () => this.maker.get('/admin/tax/hsn-codes'));
    return all.find((h) => h.code === code) ?? null;
  }

  // ---------- sourcing ----------
  async supplier(code) {
    return this.cached(`sup:${code}`, async () => {
      const rows = await this.maker.get(`/admin/src/suppliers${q({ search: code })}`);
      return rows.find((s) => s.supplierCode === code) ?? null;
    });
  }
  async paymentTerm(code) {
    const all = await this.cached('pt', () => this.maker.get('/admin/src/payment-terms'));
    return all.find((t) => t.code === code) ?? null;
  }
  async purchaseOrder(poNo) {
    return this.cached(`po:${poNo}`, async () => {
      const rows = await this.maker.get(`/admin/src/purchase-orders${q({ search: poNo, limit: 500 })}`);
      const hit = rows.find((p) => p.poNo === poNo);
      return hit ? this.maker.get(`/admin/src/purchase-orders/${hit.id}`) : null;
    });
  }

  // ---------- products ----------
  async scale(code) {
    const all = await this.cached('scales', () => this.maker.get('/admin/pim/size-scales'));
    const s = all.find((x) => x.code === code);
    if (!s) return null;
    return { ...s, sizes: (s.sizes ?? []).filter((z) => z && z.id) };
  }
  async colour(code) {
    const all = await this.cached('colours', () => this.maker.get('/admin/pim/colours'));
    return all.find((c) => c.code === code) ?? null;
  }
  async category(code) {
    const all = await this.cached('categories', () => this.maker.get('/admin/pim/categories'));
    return all.find((c) => c.code === code) ?? null;
  }
  async season(code) {
    const all = await this.cached('seasons', () => this.maker.get('/admin/pim/seasons'));
    return all.find((c) => c.code === code) ?? null;
  }
  async collection(seasonId, code) {
    const all = await this.cached(`coll:${seasonId}`, () =>
      this.maker.get(`/admin/pim/collections${q({ seasonId })}`),
    );
    return all.find((c) => c.code === code) ?? null;
  }
  /** Style with its colours and SKUs (GET /admin/pim/styles/:id), or null. */
  async style(code) {
    return this.cached(`style:${code}`, async () => {
      const rows = await this.maker.get(`/admin/pim/styles${q({ search: code, limit: 1000 })}`);
      const hit = rows.find((s) => s.styleCode === code);
      return hit ? this.maker.get(`/admin/pim/styles/${hit.id}`) : null;
    });
  }
  /** `{ styleColour, sku }` for style + colour + size codes; either may be null. */
  async sku(styleCode, colourCode, sizeCode) {
    const style = await this.style(styleCode);
    if (!style) return { style: null, styleColour: null, sku: null };
    const scCode = `${style.styleCode}-${colourCode}`;
    const styleColour = style.colours.find((c) => c.code === scCode) ?? null;
    const sku = sizeCode
      ? (style.skus.find((k) => k.styleColourCode === scCode && k.sizeCode === sizeCode) ?? null)
      : null;
    return { style, styleColour, sku };
  }
  /** True when a dry run of an earlier file would create this style colour / size. */
  pendingSku(styleCode, colourCode, sizeCode) {
    const p = this.pending.style.get(styleCode);
    if (!p || !p.colours.has(colourCode)) return false;
    if (!sizeCode) return true;
    const sizes = this.pending.scale.get(p.scale) ?? null;
    return sizes ? sizes.includes(sizeCode) : true; // existing scale: checked by the styles loader
  }

  // ---------- approvals ----------
  /**
   * The designated cut-over approver decides a request the loader raised. The API enforces maker-checker (the
   * requester can never decide) and that the approver holds the policy's role. Without an approver the request
   * stays pending in the approver's inbox and the reconciliation reports it as not yet effective.
   */
  async approve(requestId, what) {
    if (!requestId) return 'no_request';
    if (!this.approver) {
      this.log({ event: 'awaiting_approval', requestId, what });
      return 'pending';
    }
    const req = await this.approver.get(`/admin/approvals/${requestId}`);
    if (req.status !== 'pending') return req.status;
    await this.approver.post(`/admin/approvals/${requestId}/decision`, {
      decision: 'approve',
      comment: `Cut-over load: ${what}`,
    });
    this.log({ event: 'approved', requestId, what });
    return 'approved';
  }
}
