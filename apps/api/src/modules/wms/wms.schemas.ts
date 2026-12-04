import { z } from 'zod';

const Qty = z.union([z.string().regex(/^\d+(\.\d{1,3})?$/), z.number().nonnegative()]).transform(String);
const IntQty = z.coerce.number().int();
const Barcode = z.string().min(1).max(50);
const BinCode = z.string().min(1).max(30);

// ---------- receipts ----------
export const ReceiptLineIn = z
  .object({
    skuId: z.uuid().optional(),
    materialId: z.uuid().optional(),
    poLineId: z.uuid().optional(),
    qtyExpected: Qty,
    /** Only used when the receipt has no in-transit leg (the goods enter the ledger here). */
    unitCost: Qty.optional(),
  })
  .refine(
    (v) => v.poLineId || !!v.skuId !== !!v.materialId,
    'poLineId, or exactly one of skuId / materialId',
  );

export const ReceiptIn = z.object({
  locationId: z.uuid(),
  // [ASM] Transfers are received through INV (TransferService.receive), not WMS receipts.
  sourceType: z.enum(['shipment', 'material_po', 'customer_return', 'rto']),
  sourceId: z.uuid(),
  sourceRef: z.string().max(60).optional(),
  inTransitLocationId: z.uuid().optional(),
  expectedCartons: z.number().int().min(0).optional(),
  note: z.string().max(2000).optional(),
  lines: z.array(ReceiptLineIn).min(1).max(2000),
});

export const ScanIn = z
  .object({
    barcode: Barcode.optional(),
    skuId: z.uuid().optional(),
    materialId: z.uuid().optional(),
    qty: Qty.default('1'),
    cartonNo: z.string().max(40).optional(),
    damaged: z.boolean().default(false),
  })
  .refine((v) => v.barcode || v.skuId || v.materialId, 'barcode, skuId or materialId is required');

export const Photo = z.object({
  fileId: z.uuid(),
  /** The receipt line the photo shows; omitted = every discrepancy of the receipt. */
  lineId: z.uuid().optional(),
  caption: z.string().max(300).optional(),
});

export const CompleteIn = z.object({
  note: z.string().max(2000).optional(),
  photos: z.array(Photo).max(50).default([]),
});

export const ReleaseIn = z.object({
  /** Units that fail the receipt check per line (to damaged). Everything else is released for putaway. */
  lines: z.array(z.object({ lineId: z.uuid(), qtyRejected: Qty })).default([]),
  suggestedBinId: z.uuid().optional(),
});

export const ReceiptListQuery = z.object({
  locationId: z.uuid().optional(),
  status: z.string().optional(),
  sourceId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const DiscrepancyListQuery = z.object({
  status: z.enum(['open', 'resolved']).optional(),
  receiptId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const ResolveDiscrepancyIn = z.object({
  /** CTL exception resolution code: FIXED, ACCEPTED, SUPPLIER, WRITTEN_OFF, DUPLICATE. */
  reasonCode: z.string().min(1).max(20),
  note: z.string().min(1).max(2000),
});

export const AttachPhotoIn = z.object({ fileId: z.uuid(), caption: z.string().max(300).optional() });

// ---------- putaway and bin work (handheld) ----------
export const PutawayListQuery = z.object({
  locationId: z.uuid(),
  status: z.enum(['open', 'completed', 'cancelled']).default('open'),
  mine: z.coerce.boolean().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});

export const PutawayConfirmIn = z.object({
  fromBinCode: BinCode.optional(),
  toBinId: z.uuid().optional(),
  toBinCode: BinCode.optional(),
  barcode: Barcode.optional(),
  materialId: z.uuid().optional(),
  qty: Qty,
});

export const BinMoveIn = z
  .object({
    locationId: z.uuid(),
    fromBinCode: BinCode,
    toBinCode: BinCode,
    barcode: Barcode.optional(),
    materialId: z.uuid().optional(),
    qty: Qty,
  })
  .refine((v) => !!v.barcode !== !!v.materialId, 'exactly one of barcode / materialId');

export const AssignIn = z.object({ userId: z.uuid() });

export const BinCountIn = z.object({
  lines: z
    .array(
      z.object({
        barcode: Barcode.optional(),
        skuId: z.uuid().optional(),
        countedQty: IntQty.pipe(z.number().min(0)),
      }),
    )
    .min(1)
    .max(5000),
});

export const BinQuery = z.object({ locationId: z.uuid(), code: BinCode.optional() });

// ---------- picking ----------
export const PickListIn = z.discriminatedUnion('purpose', [
  z.object({ purpose: z.literal('transfer'), transferId: z.uuid(), assignedTo: z.uuid().optional() }),
  z.object({
    purpose: z.literal('online'),
    locationId: z.uuid(),
    assignedTo: z.uuid().optional(),
    /** One or more online fulfilments (a wave); each line is backed by an INV reservation made at payment. */
    fulfilments: z
      .array(
        z.object({
          fulfilmentId: z.uuid(),
          lines: z
            .array(z.object({ orderLineId: z.uuid(), reservationId: z.uuid() }))
            .min(1)
            .max(200),
        }),
      )
      .min(1)
      .max(200),
  }),
]);

export const PickListQuery = z.object({
  locationId: z.uuid().optional(),
  status: z.string().optional(),
  purpose: z.enum(['online', 'transfer']).optional(),
  mine: z.coerce.boolean().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const PickConfirmIn = z
  .object({
    binCode: BinCode.optional(),
    binId: z.uuid().optional(),
    barcode: Barcode,
    qty: IntQty.pipe(z.number().min(1)).default(1),
  })
  .refine((v) => v.binCode || v.binId, 'scan the bin (binCode or binId)');

// ---------- packing and dispatch ----------
export const PackageIn = z.object({
  pickListId: z.uuid(),
  /** Online parcels: the fulfilment packed. Transfer cartons take the pick list's transfer order. */
  fulfilmentId: z.uuid().optional(),
  weightKg: Qty.optional(),
  dimsCm: z
    .string()
    .regex(/^\d{1,4}x\d{1,4}x\d{1,4}$/)
    .optional(),
  lines: z
    .array(
      z
        .object({
          barcode: Barcode.optional(),
          skuId: z.uuid().optional(),
          qty: IntQty.pipe(z.number().min(1)),
        })
        .refine((v) => v.barcode || v.skuId, 'barcode or skuId is required'),
    )
    .min(1)
    .max(500),
});

export const LabelIn = z.object({
  courierCode: z.string().max(40).optional(),
  courierAwb: z.string().max(60).optional(),
});

export const PackageListQuery = z.object({
  locationId: z.uuid().optional(),
  status: z.enum(['packed', 'dispatched', 'cancelled']).optional(),
  transferOrderId: z.uuid().optional(),
  fulfilmentId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const ManifestIn = z.object({
  locationId: z.uuid(),
  courierCode: z.string().min(1).max(40),
  packageIds: z.array(z.uuid()).min(1).max(1000),
});

export const ManifestQuery = z.object({
  locationId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const ReportQuery = z.object({
  locationId: z.uuid(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
});
