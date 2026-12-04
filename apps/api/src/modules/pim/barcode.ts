/**
 * EAN-13 helpers. Until ENZI has a GS1 company prefix (OD-27), generated barcodes use the restricted-circulation
 * range "20" (in-store numbers, scannable by any EAN scanner, never valid outside ENZI). [ASM]
 */
export function ean13CheckDigit(first12: string): number {
  if (!/^\d{12}$/.test(first12)) throw new Error('need 12 digits');
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(first12[i]) * (i % 2 === 0 ? 1 : 3);
  return (10 - (sum % 10)) % 10;
}

export function isValidEan13(v: string): boolean {
  return /^\d{13}$/.test(v) && ean13CheckDigit(v.slice(0, 12)) === Number(v[12]);
}

export function internalEan13(sequence: number | bigint): string {
  const body = `20${String(sequence).padStart(10, '0')}`;
  if (body.length !== 12) throw new Error('barcode sequence exhausted');
  return body + ean13CheckDigit(body);
}
