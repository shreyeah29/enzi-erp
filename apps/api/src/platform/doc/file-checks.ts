/** Upload content checks (spec §13.6, SECURITY_REVIEW M7). */

/** MIME types accepted for upload. Anything else is refused at the upload intent. */
export const ALLOWED_MIME = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/heic',
  'application/pdf',
  'text/csv',
  'text/plain',
  'text/html', // server-rendered documents (PO, labels); always served as an attachment download
  'application/json',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
]);

/** Attachment purposes that must point at an image. */
export const IMAGE_PURPOSES = new Set(['inspection_photo', 'damage_photo', 'product_image']);

/** Hard cap for one object (the upload intent allows up to this; the local PUT refuses more). */
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

const startsWith = (b: Buffer, sig: number[], at = 0) => sig.every((x, i) => b[at + i] === x);
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

/** Magic-byte check for images and PDFs. Other allowed types have no reliable signature and pass. */
export function contentMatchesMime(mime: string, b: Buffer): boolean {
  switch (mime) {
    case 'image/jpeg':
      return startsWith(b, [0xff, 0xd8, 0xff]);
    case 'image/png':
      return startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case 'image/gif':
      return startsWith(b, ascii('GIF87a')) || startsWith(b, ascii('GIF89a'));
    case 'image/webp':
      return startsWith(b, ascii('RIFF')) && startsWith(b, ascii('WEBP'), 8);
    case 'image/heic':
      return startsWith(b, ascii('ftyp'), 4);
    case 'application/pdf':
      return startsWith(b, ascii('%PDF-'));
    default:
      return true;
  }
}

/**
 * Virus scanning port (spec §13.6). Production binds a ClamAV (or provider) adapter; `pending` leaves the file in
 * `scanning` until the adapter's callback calls FilesService.recordScanResult.
 */
export interface VirusScanPort {
  scan(key: string, data: Buffer): Promise<'clean' | 'infected' | 'pending'>;
}
export const VIRUS_SCAN = Symbol('VIRUS_SCAN');

/** Local adapter: no scanner installed, every file is reported clean. Refused in production (see adapter-guard). */
export class PassThroughVirusScan implements VirusScanPort {
  async scan(): Promise<'clean'> {
    return 'clean';
  }
}
