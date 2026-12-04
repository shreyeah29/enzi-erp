import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { uuidv7 } from '@enzi/domain-kernel';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { RequestContext } from '../context/request-context.js';
import { Db } from '../db/db.js';
import { getRow, insertRow, toApi, toApiAll, updateRow } from '../db/sql.js';
import { AppError } from '../errors/app-error.js';
import { AccessService } from '../iam/access.service.js';
import {
  ALLOWED_MIME,
  contentMatchesMime,
  IMAGE_PURPOSES,
  MAX_UPLOAD_BYTES,
  VIRUS_SCAN,
  type VirusScanPort,
} from './file-checks.js';
import { OBJECT_STORAGE, type ObjectStorage } from './storage.js';
import { SENSITIVE_CLASSES, SubjectScopeResolver, subjectViewPermissions } from './subject-access.js';

export const RETENTION_YEARS: Record<string, number | null> = {
  invoice_8y: 8,
  photo_2y: 2,
  hr_record: 8,
  customer_pii: null,
  general: null,
};

export const UploadIn = z.object({
  originalName: z.string().min(1).max(255),
  mimeType: z
    .string()
    .min(3)
    .max(100)
    .transform((m) => m.toLowerCase())
    .refine((m) => ALLOWED_MIME.has(m), 'File type is not allowed'),
  sizeBytes: z.number().int().nonnegative().max(MAX_UPLOAD_BYTES),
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

interface FileRow {
  id: string;
  storage_key: string;
  status: string;
  mime_type: string;
  size_bytes: string | null;
  retention_class: string;
  uploaded_by: string | null;
}

/**
 * Files and attachments (spec §4.1 doc, §7.8). Upload: intent -> direct PUT -> confirm (type check, virus scan).
 * The HTTP list/download paths check the attached subject's view permission and scope (SECURITY_REVIEW H1);
 * `attachments()` and `downloadUrl()` are for module services that have already checked access themselves.
 */
@Injectable()
export class FilesService {
  private readonly scope: SubjectScopeResolver;

  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OBJECT_STORAGE) readonly storage: ObjectStorage,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(VIRUS_SCAN) private readonly scanner: VirusScanPort,
  ) {
    this.scope = new SubjectScopeResolver(db);
  }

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
      uploadedBy: RequestContext.userId(),
    });
    return { file: toApi(row), uploadUrl: this.storage.presignPut(key, 900) };
  }

  /**
   * After the client PUT the bytes: verify they exist, are no larger than declared and match the declared type
   * (magic bytes for images and PDFs), then scan. Clean files become `stored`, infected ones `quarantined`; a
   * scanner that answers later leaves the file in `scanning`.
   */
  async confirm(id: string) {
    return this.db.tx(async () => {
      const f = await getRow<FileRow>(this.db, 'doc.file_object', id, 'File');
      if (f.status === 'stored' || f.status === 'scanning') return toApi(f);
      if (f.status !== 'pending') throw AppError.rule('FILE_NOT_AVAILABLE', `File is ${f.status}`);
      let data: Buffer;
      try {
        data = await this.storage.get(f.storage_key);
      } catch {
        throw AppError.rule('FILE_NOT_UPLOADED', 'The file has not been uploaded yet');
      }
      if (f.size_bytes !== null && data.length > Number(f.size_bytes))
        throw AppError.rule('FILE_SIZE_MISMATCH', 'The uploaded file is larger than declared', {
          declared: Number(f.size_bytes),
          actual: data.length,
        });
      if (!contentMatchesMime(f.mime_type, data))
        throw AppError.rule('FILE_TYPE_MISMATCH', `The file content is not ${f.mime_type}`);
      const verdict = await this.scanner.scan(f.storage_key, data);
      const status = verdict === 'clean' ? 'stored' : verdict === 'infected' ? 'quarantined' : 'scanning';
      const row = await updateRow(this.db, 'doc.file_object', id, {
        status,
        sizeBytes: data.length,
        sha256: createHash('sha256').update(data).digest('hex'),
      });
      if (status === 'quarantined') await this.storage.delete(f.storage_key);
      await this.audit.record({
        action: 'create',
        subjectType: 'doc.file_object',
        subjectId: id,
        after: { name: row.original_name, size: data.length, status },
      });
      return toApi(row);
    });
  }

  /** Callback for an asynchronous scanner: `scanning` -> `stored` | `quarantined`. */
  async recordScanResult(id: string, verdict: 'clean' | 'infected') {
    return this.db.tx(async () => {
      const f = await getRow<FileRow>(this.db, 'doc.file_object', id, 'File');
      if (f.status !== 'scanning') throw AppError.conflict('FILE_NOT_SCANNING', `File is ${f.status}`);
      const status = verdict === 'clean' ? 'stored' : 'quarantined';
      const row = await updateRow(this.db, 'doc.file_object', id, { status });
      if (status === 'quarantined') await this.storage.delete(f.storage_key);
      await this.audit.record({
        action: 'state_change',
        subjectType: 'doc.file_object',
        subjectId: id,
        after: { status },
      });
      return toApi(row);
    });
  }

  async downloadUrl(id: string) {
    const f = await getRow<{ storage_key: string; status: string }>(this.db, 'doc.file_object', id, 'File');
    if (f.status !== 'stored') throw AppError.rule('FILE_NOT_AVAILABLE', `File is ${f.status}`);
    return { url: this.storage.presignGet(f.storage_key, 300) };
  }

  /** HTTP download: the caller must be able to see a subject the file is attached to (H1). */
  async downloadUrlChecked(id: string) {
    const f = await getRow<FileRow>(this.db, 'doc.file_object', id, 'File');
    await this.assertCanViewFile(f);
    const out = await this.downloadUrl(id);
    if (SENSITIVE_CLASSES.has(f.retention_class))
      await this.audit.record({
        action: 'view_sensitive',
        subjectType: 'doc.file_object',
        subjectId: id,
        after: { retentionClass: f.retention_class },
      });
    return out;
  }

  /** HTTP list: needs the subject's module view permission in a scope covering the subject (H1). */
  async listAttachments(subjectType: string, subjectId: string) {
    const perms = subjectViewPermissions(subjectType);
    if (!perms.length)
      throw AppError.forbidden(
        'ATTACHMENT_SUBJECT_UNSUPPORTED',
        `Attachments of ${subjectType} are not listed here`,
      );
    if (!(await this.canViewSubject(subjectType, subjectId)))
      await this.access.assert(perms[0]!, await this.scope.target(subjectType, subjectId)); // audits, throws 403
    return this.attachments(subjectType, subjectId);
  }

  private async canViewSubject(subjectType: string, subjectId: string): Promise<boolean> {
    const perms = subjectViewPermissions(subjectType);
    if (!perms.length) return false;
    const target = await this.scope.target(subjectType, subjectId);
    for (const p of perms) if (await this.access.can(p, target)) return true;
    return false;
  }

  private async assertCanViewFile(f: FileRow) {
    if (RequestContext.actor().type === 'system') return;
    const userId = this.access.requireUserId();
    const subjects = await this.db.query<{ subject_type: string; subject_id: string }>(
      `SELECT DISTINCT subject_type, subject_id FROM doc.attachment WHERE file_id = $1`,
      [f.id],
    );
    if (!subjects.length && f.uploaded_by === userId) return;
    for (const s of subjects) if (await this.canViewSubject(s.subject_type, s.subject_id)) return;
    await this.audit.recordDetached({
      action: 'denied',
      subjectType: 'doc.file_object',
      subjectId: f.id,
      after: { reason: 'file_access' },
    });
    throw AppError.forbidden('FILE_FORBIDDEN', 'You cannot view this file');
  }

  async attach(v: z.infer<typeof AttachIn>) {
    return this.db.tx(async () => {
      const f = await getRow<FileRow>(this.db, 'doc.file_object', v.fileId, 'File');
      if (f.status !== 'stored')
        throw AppError.rule('FILE_NOT_UPLOADED', 'Confirm the upload before attaching it');
      if (IMAGE_PURPOSES.has(v.purpose) && !f.mime_type.startsWith('image/'))
        throw AppError.rule('FILE_TYPE_MISMATCH', `A ${v.purpose} must be an image`);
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
