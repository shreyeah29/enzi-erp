import { z } from 'zod';

const code = (max: number) =>
  z
    .string()
    .trim()
    .toUpperCase()
    .min(1)
    .max(max)
    .regex(/^[A-Z0-9][A-Z0-9_-]*$/);
const money = z.union([z.string().regex(/^\d+(\.\d{1,4})?$/), z.number().positive()]).transform(String);

export const SeasonIn = z.object({
  code: code(10),
  name: z.string().min(1).max(80),
  startDate: z.iso.date(),
  endDate: z.iso.date(),
});
export const CollectionIn = z.object({
  seasonId: z.uuid(),
  code: code(20),
  name: z.string().min(1).max(120),
});
export const DropIn = z.object({
  collectionId: z.uuid(),
  code: code(20),
  name: z.string().min(1).max(120),
  releaseAt: z.iso.datetime({ offset: true }).optional(),
  memberEarlyAccessAt: z.iso.datetime({ offset: true }).optional(),
});
export const CategoryIn = z.object({
  parentId: z.uuid().optional(),
  code: code(20).regex(/^[A-Z0-9_]+$/),
  name: z.string().min(1).max(80),
});
export const SizeScaleIn = z.object({
  code: code(20),
  name: z.string().min(1).max(80),
  sizes: z
    .array(
      z.object({
        code: z
          .string()
          .toUpperCase()
          .regex(/^[A-Z0-9]{1,10}$/),
        label: z.string().min(1).max(20),
      }),
    )
    .min(1)
    .max(40),
});
export const ColourIn = z.object({
  code: z
    .string()
    .toUpperCase()
    .regex(/^[A-Z0-9]{2,10}$/),
  name: z.string().min(1).max(60),
  colourFamily: z.string().max(30).optional(),
  hex: z
    .string()
    .regex(/^#[0-9A-Fa-f]{6}$/)
    .optional(),
});

export const StyleIn = z.object({
  styleCode: code(20),
  name: z.string().trim().min(1).max(120),
  categoryId: z.uuid(),
  gender: z.enum(['men', 'women', 'unisex', 'na']),
  seasonId: z.uuid(),
  collectionId: z.uuid().optional(),
  sizeScaleId: z.uuid(),
  hsnCodeId: z.uuid().optional(),
  description: z.string().max(4000).optional(),
  careInstructions: z.string().max(2000).optional(),
  isApparel: z.boolean().default(true),
  technologyIds: z.array(z.uuid()).default([]),
});
export const StylePatch = StyleIn.omit({ technologyIds: true })
  .partial()
  .extend({ technologyIds: z.array(z.uuid()).optional() });

export const StyleColourIn = z.object({
  colourId: z.uuid(),
  dropReleaseId: z.uuid().optional(),
  unitWeightKg: z
    .union([z.string().regex(/^\d+(\.\d{1,3})?$/), z.number().positive()])
    .transform(String)
    .optional(),
});
export const SkuPatch = z.object({
  unitWeightKg: z
    .union([z.string().regex(/^\d+(\.\d{1,3})?$/), z.number().positive()])
    .transform(String)
    .optional(),
  status: z.enum(['active', 'blocked', 'discontinued']).optional(),
});
export const BarcodeIn = z.object({
  value: z.string().min(4).max(50),
  symbology: z.enum(['EAN13', 'CODE128']),
  isPrimary: z.boolean().default(false),
  source: z.enum(['enzi_generated', 'supplier']).default('supplier'),
});

export const MaterialIn = z.object({
  materialCode: code(30),
  name: z.string().min(1).max(120),
  materialType: z.enum(['fabric', 'trim', 'label', 'packaging', 'other']),
  composition: z.string().max(200).optional(),
  construction: z.string().max(80).optional(),
  widthCm: z.union([z.string(), z.number()]).transform(String).optional(),
  gsm: z.union([z.string(), z.number()]).transform(String).optional(),
  colourId: z.uuid().optional(),
  baseUom: z.string().max(10),
  defaultSupplierId: z.uuid().optional(),
  attributes: z.record(z.string(), z.unknown()).default({}),
  technologyIds: z.array(z.uuid()).default([]),
  conversions: z
    .array(z.object({ fromUom: z.string(), toUom: z.string(), factor: z.union([z.string(), z.number()]) }))
    .default([]),
});
export const MaterialPatch = MaterialIn.omit({ materialCode: true })
  .partial()
  .extend({ status: z.enum(['active', 'inactive']).optional() });

export const PriceChangeIn = z.object({
  priceList: z.enum(['RETAIL_INR', 'MEMBER_INR']),
  validFrom: z.iso.date(),
  reason: z.string().max(300).optional(),
  lines: z
    .array(
      z
        .object({
          styleColourId: z.uuid().optional(),
          skuId: z.uuid().optional(),
          price: money,
          mrp: money.optional(),
        })
        .refine((l) => !!l.styleColourId !== !!l.skuId, 'give exactly one of styleColourId or skuId'),
    )
    .min(1)
    .max(2000),
});
