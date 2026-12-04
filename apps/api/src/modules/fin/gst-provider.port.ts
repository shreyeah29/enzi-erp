import { createHash, randomInt } from 'node:crypto';

/**
 * GST service provider port (spec §9.1 GstProviderPort, §9.2 I7): IRN for e-invoices and e-way bills, one API call
 * per document. The provider is not chosen (OD-30); the sandbox adapter below is used until it is, and in tests.
 */
export interface GstProviderPort {
  generateIrn(doc: {
    sellerGstin: string;
    buyerGstin: string | null;
    docKind: string;
    docNo: string;
    docDate: string;
    total: string;
  }): Promise<{ irn: string; ackNo: string; ackDate: Date; signedQr: string }>;
  generateEwayBill(req: {
    fromGstin: string;
    toGstin: string;
    docNo: string | null;
    value: string;
    vehicleNo: string | null;
    transportMode: string;
    distanceKm: number | null;
  }): Promise<{ ewbNo: string; generatedAt: Date; validUntil: Date }>;
}
export const GST_PROVIDER = Symbol('FIN_GST_PROVIDER');

/**
 * Sandbox GSP: a fake IRN (64 hex characters, as the IRP returns) and a 12-digit e-way bill number. Never contacts a
 * real provider. `failNext(n)` makes the next n calls fail, to exercise the queue and retry path.
 * [ASM OD-30] E-way bill validity is 1 day per 200 km (minimum 1 day), as on the NIC portal for normal cargo.
 */
export class SandboxGstProvider implements GstProviderPort {
  private failures = 0;
  readonly calls: { kind: 'irn' | 'ewb'; ref: string }[] = [];

  failNext(n = 1) {
    this.failures = n;
  }

  private maybeFail(kind: string) {
    if (this.failures > 0) {
      this.failures--;
      throw new Error(`Sandbox GSP unavailable (${kind})`);
    }
  }

  async generateIrn(doc: Parameters<GstProviderPort['generateIrn']>[0]) {
    this.maybeFail('irn');
    const irn = createHash('sha256')
      .update(`${doc.sellerGstin}|${doc.docKind}|${doc.docNo}|${doc.docDate}`)
      .digest('hex');
    this.calls.push({ kind: 'irn', ref: doc.docNo });
    return {
      irn,
      ackNo: String(randomInt(10 ** 11, 10 ** 12 - 1)) + String(randomInt(100, 999)),
      ackDate: new Date(),
      signedQr: `SANDBOX.${Buffer.from(JSON.stringify({ irn, total: doc.total })).toString('base64url')}`,
    };
  }

  async generateEwayBill(req: Parameters<GstProviderPort['generateEwayBill']>[0]) {
    this.maybeFail('ewb');
    const ewbNo = String(randomInt(10 ** 11, 10 ** 12 - 1));
    this.calls.push({ kind: 'ewb', ref: ewbNo });
    const days = Math.max(1, Math.ceil((req.distanceKm ?? 1) / 200));
    const generatedAt = new Date();
    return { ewbNo, generatedAt, validUntil: new Date(generatedAt.getTime() + days * 86400_000) };
  }
}
