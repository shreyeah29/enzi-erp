import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { z } from 'zod';
import { AppError } from '../errors/app-error.js';
import { parse } from '../http/validation.js';
import { Public, RequirePermission } from '../iam/permissions.decorator.js';
import { MAX_UPLOAD_BYTES } from './file-checks.js';
import { AttachIn, FilesService, UploadIn } from './files.service.js';
import { LocalDiskStorage } from './storage.js';

interface RawReq {
  on(ev: 'data', cb: (c: Buffer) => void): void;
  on(ev: 'end', cb: () => void): void;
  on(ev: 'error', cb: (e: Error) => void): void;
}
interface RawRes {
  setHeader(k: string, v: string): void;
  send(b: Buffer): void;
  status(c: number): RawRes;
}

const Blob = z.object({
  op: z.enum(['put', 'get']),
  key: z.string().min(1),
  exp: z.coerce.number(),
  sig: z.string(),
});

@Controller()
export class FilesController {
  constructor(@Inject(FilesService) private readonly files: FilesService) {}

  @Post('admin/files')
  @RequirePermission('doc.file.upload')
  create(@Body() b: unknown) {
    return this.files.createUpload(parse(UploadIn, b));
  }

  @Post('admin/files/:id/confirm')
  @HttpCode(200)
  @RequirePermission('doc.file.upload')
  confirm(@Param('id', ParseUUIDPipe) id: string) {
    return this.files.confirm(id);
  }

  @Get('admin/files/:id/download-url')
  @RequirePermission('doc.file.view')
  download(@Param('id', ParseUUIDPipe) id: string) {
    return this.files.downloadUrlChecked(id);
  }

  @Post('admin/files/:id/legal-hold')
  @HttpCode(200)
  @RequirePermission('doc.file.legal_hold')
  hold(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.files.setLegalHold(id, parse(z.object({ hold: z.boolean() }), b).hold);
  }

  @Post('admin/attachments')
  @RequirePermission('doc.file.upload')
  attach(@Body() b: unknown) {
    return this.files.attach(parse(AttachIn, b));
  }

  @Get('admin/attachments')
  @RequirePermission('doc.file.view')
  list(@Query() q: unknown) {
    const f = parse(z.object({ subjectType: z.string(), subjectId: z.uuid() }), q);
    return this.files.listAttachments(f.subjectType, f.subjectId);
  }

  /** Local-storage stand-in for S3 presigned URLs (development and tests only). */
  @Public()
  @Put('files/blob')
  @HttpCode(204)
  async putBlob(@Query() q: unknown, @Req() req: RawReq) {
    const s = this.local();
    const b = parse(Blob, q);
    if (b.op !== 'put' || !s.verify('put', b.key, b.exp, b.sig))
      throw AppError.forbidden('SIGNATURE_INVALID', 'Upload URL is invalid or expired');
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    await new Promise<void>((resolve, reject) => {
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_UPLOAD_BYTES) tooLarge = true;
        else chunks.push(c);
      });
      req.on('end', () => resolve());
      req.on('error', reject);
    });
    if (tooLarge)
      throw new AppError(413, 'FILE_TOO_LARGE', `Uploads are limited to ${MAX_UPLOAD_BYTES} bytes`);
    await s.put(b.key, Buffer.concat(chunks));
  }

  @Public()
  @Get('files/blob')
  async getBlob(@Query() q: unknown, @Res() res: RawRes) {
    const s = this.local();
    const b = parse(Blob, q);
    if (b.op !== 'get' || !s.verify('get', b.key, b.exp, b.sig))
      throw AppError.forbidden('SIGNATURE_INVALID', 'Download URL is invalid or expired');
    res.setHeader('content-type', 'application/octet-stream');
    res.setHeader('content-disposition', 'attachment');
    res.status(200).send(await s.get(b.key));
  }

  private local(): LocalDiskStorage {
    if (!(this.files.storage instanceof LocalDiskStorage)) throw AppError.notFound('Route');
    return this.files.storage;
  }
}
