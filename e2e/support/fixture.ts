import { readFileSync } from 'node:fs';
import { FIXTURE_PATH } from '../env.js';

export interface Sku {
  id: string;
  skuCode: string;
  sizeCode: string;
  barcode: string;
}
export interface SeedStyle {
  styleId: string;
  styleCode: string;
  styleColourId: string;
  skus: Sku[];
}
export interface SeedUser {
  id: string;
  email: string;
}
export interface Till {
  registerId: string;
  registerCode: string;
  deviceToken: string;
}
type UserKey =
  | 'merch'
  | 'founder'
  | 'sm'
  | 'qcm'
  | 'insp'
  | 'ecom'
  | 'whSup'
  | 'whOp'
  | 'transferOps'
  | 'cashier'
  | 'cashierA11y';

/** The dataset written by seed/seed.ts (see that file for what each entry is). */
export interface Fixture {
  tag: string;
  password: string;
  legalEntityId: string;
  warehouse: { id: string; code: string; name: string };
  store: { id: string; code: string; name: string };
  category: { id: string; code: string };
  legging: SeedStyle;
  poStyle: SeedStyle;
  supplier: { id: string; code: string };
  qa: { poId: string; poNo: string; inspectionId: string; inspectionNo: string };
  tills: { flow: Till; a11y: Till };
  users: Record<UserKey, SeedUser>;
}

let cached: Fixture | undefined;
export function fx(): Fixture {
  cached ??= JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as Fixture;
  return cached;
}

export const sku = (s: SeedStyle, size: string): Sku => {
  const k = s.skus.find((x) => x.sizeCode === size);
  if (!k) throw new Error(`no size ${size} in ${s.styleCode}`);
  return k;
};
