// Loader registry, in load order: each file may reference what the files before it create.
//
// A loader is an object with:
//   entity, file, headers        CSV contract (templates/<file> has these headers)
//   required, restricted          required columns; RESTRICTED columns masked in every report and log
//   key(data)                     natural key; rows with the same key form one load unit (a style, a PO, a scale)
//   validate(unit, ctx)           -> error messages ("line N: ..." targets one row); read-only API calls only
//   status(unit, ctx)             -> 'loaded' | 'partial' | 'new' (idempotency: 'loaded' is skipped)
//   register(unit, ctx)           optional: record keys a dry run would create, for later files to validate against
//   load(unit, ctx, state)        create through the API; must itself skip whatever already exists
//   loadBatch(plan, ctx)          optional instead of load: one API document for many rows; Map key -> result
import barcodes from './barcodes.mjs';
import colours from './colours.mjs';
import hsn from './hsn.mjs';
import inFlightPos from './in-flight-pos.mjs';
import openingStock from './opening-stock.mjs';
import prices from './prices.mjs';
import sizeScales from './size-scales.mjs';
import styles from './styles.mjs';
import suppliers from './suppliers.mjs';

export const LOADERS = [
  hsn,
  suppliers,
  sizeScales,
  colours,
  styles,
  barcodes,
  prices,
  inFlightPos,
  openingStock,
];

export const byEntity = (name) => LOADERS.find((l) => l.entity === name);
