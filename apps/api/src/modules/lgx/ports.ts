import { Injectable } from '@nestjs/common';

/**
 * External logistics integrations behind ports (spec §9.1). The forwarder (I14) is "manual for now" [OWN DQ 5.4]
 * and its API is [FUT]; the customs broker files the bill of entry outside ENZI. The manual adapters below keep the
 * flow working with data entered by the Logistics Coordinator; a real adapter replaces only the provider binding.
 */

export interface ShipmentRef {
  shipmentId: string;
  shipmentNo: string;
  mode: string;
  blAwbNo: string | null;
  forwarderSupplierId: string | null;
}

export interface TrackingUpdate {
  eventCode: string;
  eventAt: string;
  locationText?: string | null;
  note?: string | null;
  revisedEta?: string | null;
}

export interface ForwarderPort {
  readonly name: string;
  /** Book the shipment with the forwarder. Returns the forwarder's booking reference when it issues one. */
  book(s: ShipmentRef, manualRef?: string | null): Promise<{ bookingRef: string | null }>;
  /** Tracking updates since the last sync. A manual forwarder has none: events are typed in. */
  trackingUpdates(s: ShipmentRef): Promise<TrackingUpdate[]>;
}

export interface BillOfEntryFiling {
  shipmentNo: string;
  billOfEntryNo: string;
  beDate: string;
  portCode: string;
  customsBrokerSupplierId: string | null;
}

export interface CustomsBrokerPort {
  readonly name: string;
  /** Record the bill of entry with the broker. Returns the broker's reference (manual: the BoE number). */
  fileBillOfEntry(f: BillOfEntryFiling): Promise<{ brokerRef: string | null }>;
  /** The broker's view of clearance. Manual: unknown (the coordinator marks clearance in ENZI). */
  clearanceStatus(billOfEntryNo: string): Promise<'unknown' | 'filed' | 'held' | 'cleared'>;
}

export const FORWARDER_PORT = Symbol('LGX_FORWARDER_PORT');
export const CUSTOMS_BROKER_PORT = Symbol('LGX_CUSTOMS_BROKER_PORT');

@Injectable()
export class ManualForwarder implements ForwarderPort {
  readonly name = 'manual';
  async book(_s: ShipmentRef, manualRef?: string | null) {
    return { bookingRef: manualRef ?? null };
  }
  async trackingUpdates(): Promise<TrackingUpdate[]> {
    return [];
  }
}

@Injectable()
export class ManualCustomsBroker implements CustomsBrokerPort {
  readonly name = 'manual';
  async fileBillOfEntry(f: BillOfEntryFiling) {
    return { brokerRef: f.billOfEntryNo };
  }
  async clearanceStatus(): Promise<'unknown'> {
    return 'unknown';
  }
}
