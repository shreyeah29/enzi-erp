import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { uuidv7 } from '@enzi/domain-kernel';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { Db } from '../db/db.js';
import { getRow, insertRow, toApi, toApiAll, updateRow } from '../db/sql.js';
import { AppError } from '../errors/app-error.js';
import { OBJECT_STORAGE, type ObjectStorage } from './storage.js';

export const RETENTION_YEARS: Record<string, number | null> = {
  invoice_8y: 8,
  photo_2y: 2,
  hr_record: 8,
  customer_pii: null,
  general: null,
};

export const UploadIn = z.object({
  originalName: z.string().min(1).max(255),
  mimeType: z.string().min(3).max(100),
  sizeBytes: z
    .number()
    .int()
    .nonnegative()
    .max(50 * 1024 * 1024),
  retentionClass: z
    .enum(['invoice_8y', 'photo_2y', 'hr_record', 'customer_pii', 'general'])
    .default('general'),
});
export const AttachIn = z.object({
  fileId: z.uuid(),
  subjectType: z.string().min(3).max(60),
  subjectId: z.uuid(),
  purpose: z.enum([
    'inspection_photo',
    'shipment_doc',
    'receipt',
    'tech_pack',
    'factory_report',
    'damage_photo',
    'product_image',
    'contract',
    'other',
  ]),
  caption: z.string().max(300).optional(),
  capturedAt: z.iso.datetime().optional(),
  geoLat: z.number().min(-90).max(90).optional(),
  geoLng: z.number().min(-180).max(180).optional(),
  sortOrder: z.number().int().default(0),
});

/** Files and attachments (spec §4.1 doc, §7.8). Upload: intent -> direct PUT -> confirm. */
@Injectable()
export class FilesService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OBJECT_STORAGE) readonly storage: ObjectStorage,
  ) {}

  async createUpload(v: z.infer<typeof UploadIn>) {
    const id = uuidv7();
    const safe = v.originalName.replace(/[^\w.-]+/g, '_').slice(-120);
    const key = `${new Date().toISOString().slice(0, 7)}/${id}/${safe}`;
    const years = RETENTION_YEARS[v.retentionClass];
    const row = await insertRow(this.db, 'doc.file_object', {
      storageKey: key,
      originalName: v.originalName,
      mimeType: v.mimeType,
      sizeBytes: v.sizeBytes,
      retentionClass: v.retentionClass,
      deleteAfter: years
        ? new Date(Date.now() + years * 365.25 * 86400_000).toISOString().slice(0, 10)
        : null,
      uploadedBy: null,
    });
    return { file: toApi(row), uploadUrl: this.storage.presignPut(key, 900) };
  }

  /** After the client PUT the bytes: verify they exist, record size and checksum. */
  async confirm(id: string) {
    return this.db.tx(async () => {
      const f = await getRow<{ storage_key: string; status: string }>(this.db, 'doc.file_object', id, 'File');
      if (f.status === 'stored') return toApi(f);
      let data: Buffer;
      try {
        data = await this.storage.get(f.storage_key);
      } catch {
        throw AppError.rule('FILE_NOT_UPLOADED', 'The file has not been uploaded yet');
      }
      const row = await updateRow(this.db, 'doc.file_object', id, {
        status: 'stored',
        sizeBytes: data.length,
        sha256: createHash('sha256').update(data).digest('hex'),
      });
      await this.audit.record({
        action: 'create',
        subjectType: 'doc.file_object',
        subjectId: id,
        after: { name: row.original_name, size: data.length },
      });
      return toApi(row);
    });
  }

  async downloadUrl(id: string) {
    const f = await getRow<{ storage_key: string; status: string }>(this.db, 'doc.file_object', id, 'File');
    if (f.status !== 'stored') throw AppError.rule('FILE_NOT_AVAILABLE', `File is ${f.status}`);
    return { url: this.storage.presignGet(f.storage_key, 300) };
  }

  async attach(v: z.infer<typeof AttachIn>) {
    return this.db.tx(async () => {
      const f = await getRow<{ status: string; retention_class: string }>(
        this.db,
        'doc.file_object',
        v.fileId,
        'File',
      );
      if (f.status !== 'stored')
        throw AppError.rule('FILE_NOT_UPLOADED', 'Confirm the upload before attaching it');
      const row = await insertRow(this.db, 'doc.attachment', v);
      await this.audit.record({
        action: 'create',
        subjectType: 'doc.attachment',
        subjectId: row.id as string,
        after: row,
      });
      return toApi(row);
    });
  }

  async attachments(subjectType: string, subjectId: string) {
    return toApiAll(
      await this.db.query(
        `SELECT a.*, f.original_name, f.mime_type, f.size_bytes, f.status AS file_status FROM doc.attachment a
         JOIN doc.file_object f ON f.id = a.file_id WHERE a.subject_type = $1 AND a.subject_id = $2 ORDER BY a.sort_order, a.created_at`,
        [subjectType, subjectId],
      ),
    );
  }

  async countAttachments(subjectType: string, subjectId: string, purpose?: string): Promise<number> {
    const r = await this.db.one<{ n: string }>(
      `SELECT count(*) AS n FROM doc.attachment a JOIN doc.file_object f ON f.id = a.file_id
       WHERE a.subject_type = $1 AND a.subject_id = $2 AND ($3::text IS NULL OR a.purpose = $3) AND f.status = 'stored'`,
      [subjectType, subjectId, purpose ?? null],
    );
    return Number(r?.n ?? 0);
  }

  async setLegalHold(id: string, hold: boolean) {
    return this.db.tx(async () => {
      const row = await updateRow(this.db, 'doc.file_object', id, { legalHold: hold });
      await this.audit.record({
        action: 'update',
        subjectType: 'doc.file_object',
        subjectId: id,
        after: { legalHold: hold },
      });
      return toApi(row);
    });
  }

  /** Retention purge (spec §13.4, AC-47): delete objects past delete_after unless on legal hold. */
  async purgeExpired(today = new Date().toISOString().slice(0, 10)): Promise<number> {
    const rows = await this.db.query<{ id: string; storage_key: string }>(
      `SELECT id, storage_key FROM doc.file_object WHERE status = 'stored' AND delete_after IS NOT NULL AND delete_after < $1 AND NOT legal_hold LIMIT 500`,
      [today],
    );
    for (const r of rows) {
      await this.storage.delete(r.storage_key);
      await this.db.query(`UPDATE doc.file_object SET status = 'purged', updated_at = now() WHERE id = $1`, [
        r.id,
      ]);
      await this.audit.record({
        action: 'delete',
        subjectType: 'doc.file_object',
        subjectId: r.id,
        after: { reason: 'retention' },
      });
    }
    return rows.length;
  }
}
