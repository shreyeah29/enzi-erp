const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 });

/** INR with lakh separators (spec §12.1 locale); whole rupees drop the paise. */
export function money(v: string | number | null | undefined): string {
  if (v === null || v === undefined || v === '') return '';
  const n = Number(v);
  const s = inr.format(n);
  return Number.isInteger(n) ? s.replace(/\.00$/, '') : s;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** DD-MMM-YYYY (spec §12.1). */
export function date(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getDate()).padStart(2, '0')}-${MONTHS[d.getMonth()]}-${d.getFullYear()}`;
}

/** `pending_payment` → `Pending payment`. */
export function label(status: string): string {
  const s = status.replace(/_/g, ' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

const SWATCHES: Record<string, string> = {
  black: '#1b1b1b',
  white: '#f7f7f5',
  grey: '#8d8d8d',
  gray: '#8d8d8d',
  charcoal: '#3a3a3a',
  navy: '#1f2a44',
  blue: '#3557a5',
  red: '#b23a3a',
  maroon: '#6b2232',
  green: '#3d6b4a',
  olive: '#6b6b3d',
  sage: '#9fae96',
  beige: '#d9c8a9',
  sand: '#d8c7a4',
  cream: '#efe6d2',
  pink: '#e3a6b4',
  lilac: '#b9a6d3',
  yellow: '#e4c34a',
  orange: '#d9793b',
  brown: '#6e4b33',
};

/** A display colour for a colourway (the catalogue has names, not hex values). */
export function swatch(colourName: string): string {
  const n = colourName.toLowerCase();
  for (const [k, v] of Object.entries(SWATCHES)) if (n.includes(k)) return v;
  let h = 0;
  for (const ch of n) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return `hsl(${h} 25% 55%)`;
}

/** `TEE` / `jogger_pants` → `Tee` / `Jogger pants`. */
export function categoryName(code: string): string {
  return label(code.toLowerCase());
}

/** GST state codes (two digits, as the checkout API expects) for the shipping address. */
export const STATES: [string, string][] = [
  ['35', 'Andaman and Nicobar Islands'],
  ['37', 'Andhra Pradesh'],
  ['12', 'Arunachal Pradesh'],
  ['18', 'Assam'],
  ['10', 'Bihar'],
  ['04', 'Chandigarh'],
  ['22', 'Chhattisgarh'],
  ['26', 'Dadra and Nagar Haveli and Daman and Diu'],
  ['07', 'Delhi'],
  ['30', 'Goa'],
  ['24', 'Gujarat'],
  ['06', 'Haryana'],
  ['02', 'Himachal Pradesh'],
  ['01', 'Jammu and Kashmir'],
  ['20', 'Jharkhand'],
  ['29', 'Karnataka'],
  ['32', 'Kerala'],
  ['38', 'Ladakh'],
  ['31', 'Lakshadweep'],
  ['23', 'Madhya Pradesh'],
  ['27', 'Maharashtra'],
  ['14', 'Manipur'],
  ['17', 'Meghalaya'],
  ['15', 'Mizoram'],
  ['13', 'Nagaland'],
  ['21', 'Odisha'],
  ['34', 'Puducherry'],
  ['03', 'Punjab'],
  ['08', 'Rajasthan'],
  ['11', 'Sikkim'],
  ['33', 'Tamil Nadu'],
  ['36', 'Telangana'],
  ['16', 'Tripura'],
  ['09', 'Uttar Pradesh'],
  ['05', 'Uttarakhand'],
  ['19', 'West Bengal'],
];
