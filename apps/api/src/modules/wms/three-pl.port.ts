import { Injectable } from '@nestjs/common';

/** Injection token for the warehouse operator port (spec §9.1, I12). */
export const THREE_PL_PORT = Symbol('WMS_THREE_PL_PORT');

export interface AsnMessage {
  receiptId: string;
  receiptNo: string;
  locationId: string;
  sourceType: string;
  sourceId: string;
  lines: { lineId: string; skuId: string | null; materialId: string | null; qtyExpected: string }[];
}

export interface PickRequestMessage {
  pickListId: string;
  pickListNo: string;
  locationId: string;
  purpose: 'online' | 'transfer';
  tasks: {
    taskId: string;
    skuId: string;
    binId: string;
    qty: number;
    sourceType: string;
    sourceId: string;
  }[];
}

export interface DispatchMessage {
  packageIds: string[];
  sourceType: string;
  sourceId: string;
}

/**
 * Who runs the warehouse (OD-26). A 3PL adapter would send ASNs and pick requests out and feed receipt, pick and ship
 * confirmations back into the same WMS services (I12), so INV contracts do not change. Each call returns whether the
 * work was handed to the third party (true) or stays with ENZI staff on the handheld (false).
 */
export interface ThreePlPort {
  readonly operator: 'enzi' | 'third_party';
  sendAsn(m: AsnMessage): Promise<boolean>;
  sendPickRequest(m: PickRequestMessage): Promise<boolean>;
  notifyDispatch(m: DispatchMessage): Promise<boolean>;
}

/** [ASM OD-26] Default: the warehouse is ENZI-operated with ENZI WMS; nothing leaves the system. */
@Injectable()
export class InHouseWarehouse implements ThreePlPort {
  readonly operator = 'enzi' as const;
  sendAsn(): Promise<boolean> {
    return Promise.resolve(false);
  }
  sendPickRequest(): Promise<boolean> {
    return Promise.resolve(false);
  }
  notifyDispatch(): Promise<boolean> {
    return Promise.resolve(false);
  }
}
