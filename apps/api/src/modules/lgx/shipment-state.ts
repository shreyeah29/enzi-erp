import type { AuditService } from '../../platform/audit/audit.service.js';
import type { Db } from '../../platform/db/db.js';
import { lockRow, updateRow } from '../../platform/db/sql.js';
import { AppError } from '../../platform/errors/app-error.js';
import { type ShipmentAction, shipmentLifecycle, type ShipmentStatus } from './lgx.rules.js';

export const SHIPMENT = 'lgx.shipment';

export interface ShipmentRow {
  id: string;
  shipment_no: string;
  mode: string;
  is_urgent: boolean;
  destination_location_id: string;
  in_transit_location_id: string;
  forwarder_supplier_id: string | null;
  carrier_supplier_id: string | null;
  customs_broker_supplier_id: string | null;
  booking_ref: string | null;
  bl_awb_no: string | null;
  etd: string | null;
  eta: string | null;
  atd: string | null;
  ata: string | null;
  buyer_legal_entity_id: string;
  importer_legal_entity_id: string;
  status: ShipmentStatus;
  late_flagged_at: Date | null;
  row_version: number;
}

export interface ShipmentLineRow {
  id: string;
  shipment_id: string;
  line_no: number;
  po_id: string;
  po_line_id: string;
  sku_id: string;
  qty_shipped: number;
  cartons: number | null;
  gross_weight_kg: string | null;
  net_weight_kg: string | null;
  fob_unit_price: string;
  fob_value: string;
  fob_currency: string;
  buyer_unit_cost: string | null;
  ic_unit_price: string | null;
  ic_currency: string | null;
  ic_amount: string | null;
  importer_unit_cost: string | null;
  importer_value: string | null;
  qty_received: number;
  qty_damaged: number;
}

export function lockShipment(db: Db, id: string) {
  return lockRow<ShipmentRow>(db, 'lgx.shipment', id, 'Shipment');
}

export function shipmentLines(db: Db, id: string, forUpdate = false) {
  return db.query<ShipmentLineRow>(
    `SELECT * FROM lgx.shipment_line WHERE shipment_id = $1 ORDER BY line_no${forUpdate ? ' FOR UPDATE' : ''}`,
    [id],
  );
}

/** Apply a lifecycle action (state machine, §5.11.1) and audit it. */
export async function transition(
  db: Db,
  audit: AuditService,
  s: ShipmentRow,
  action: ShipmentAction,
  extra: Record<string, unknown> = {},
): Promise<ShipmentRow> {
  const r = shipmentLifecycle.transition(s.status, action);
  if (!r.ok) throw AppError.conflict(r.code, r.message, r.details);
  const row = await updateRow<ShipmentRow>(db, 'lgx.shipment', s.id, { status: r.value, ...extra });
  await audit.record({
    action: 'state_change',
    subjectType: SHIPMENT,
    subjectId: s.id,
    before: { status: s.status },
    after: { status: r.value, action, ...extra },
  });
  return row;
}
