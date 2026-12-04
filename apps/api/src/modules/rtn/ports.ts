import { randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';

/**
 * Reverse pickup (spec §4.13 b, §9.1 I3 "reverse pickup"). The OMS `CourierPort` books forward shipments only, so RTN
 * has its own port for the courier collecting a return from the customer. Provider not chosen: OD-24 (default: an
 * aggregator with reverse pickup).
 */
export const REVERSE_PICKUP = Symbol('RTN_REVERSE_PICKUP');

export interface ReversePickupPort {
  readonly name: string;
  book(v: {
    returnNo: string;
    orderRef: string;
    toLocationId: string;
    units: number;
  }): Promise<{ courierCode: string; awbNo: string; trackingUrl: string }>;
}

/** Local adapter until OD-24 is decided: books a reverse AWB immediately. */
@Injectable()
export class FakeReversePickup implements ReversePickupPort {
  readonly name = 'fake';
  readonly booked: { returnNo: string; awbNo: string }[] = [];

  book(v: { returnNo: string }) {
    const awbNo = `RV${Date.now().toString(36).toUpperCase()}${randomBytes(3).toString('hex').toUpperCase()}`;
    this.booked.push({ returnNo: v.returnNo, awbNo });
    return Promise.resolve({
      courierCode: 'FAKEAGG',
      awbNo,
      trackingUrl: `https://track.example.invalid/${awbNo}`,
    });
  }
}
