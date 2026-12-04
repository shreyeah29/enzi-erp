import { uuidv7 } from '@enzi/domain-kernel';
import { StockService } from '../../src/modules/inv/index.js';
import { RequestContext } from '../../src/platform/context/request-context.js';
import { type Harness, uniq } from './harness.js';
import { type InvWorld, invWorld } from './inv.js';

export interface RplWorld extends InvWorld {
  /** A third store of the IN entity (Bengaluru). */
  blr: string;
}

/** INV world plus a third store, all supplied by the one IN warehouse. */
export async function rplWorld(h: Harness): Promise<RplWorld> {
  const w = await invWorld(h);
  const mum = await h.db.one<{ tax_registration_id: string }>(
    `SELECT tax_registration_id FROM org.location WHERE id = $1`,
    [w.org.locations.mum],
  );
  const blr = uuidv7();
  await h.db.query(
    `INSERT INTO org.location (id, code, name, type, legal_entity_id, tax_registration_id, city, state_code, country_code, is_sellable)
     VALUES ($1,$2,'Bengaluru store','store',$3,$4,'Bengaluru','27','IN',true)`,
    [blr, `ST-BLR-${uniq()}`.slice(0, 20), w.org.legalEntities.in, mum!.tax_registration_id],
  );
  return { ...w, blr };
}

/** Put stock in transit to a store (as a dispatched transfer would). */
export function inTransit(h: Harness, skuId: string, locationId: string, qty: number) {
  return RequestContext.asSystem(() =>
    h.app.get(StockService).post({
      movementType: 'transfer_dispatch',
      skuId,
      locationId,
      stockStatus: 'in_transit',
      qty,
      unitCost: '400',
      sourceType: 'test.transit',
      sourceId: uuidv7(),
    }),
  );
}
