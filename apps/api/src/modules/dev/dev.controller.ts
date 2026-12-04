import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { ifMatch } from '../../platform/db/sql.js';
import { parse } from '../../platform/http/validation.js';
import { RequirePermission } from '../../platform/iam/permissions.decorator.js';
import * as S from './dev.schemas.js';
import { DevService } from './dev.service.js';
import { SampleService } from './sample.service.js';
import { TechPackService } from './tech-pack.service.js';

/** DEV Back Office API (spec §8.2): tech packs, measurements, BOM, samples and reviews. */
@Controller('admin/dev')
export class DevController {
  constructor(
    @Inject(TechPackService) private readonly techPacks: TechPackService,
    @Inject(SampleService) private readonly samples: SampleService,
    @Inject(DevService) private readonly dev: DevService,
  ) {}

  // ---------- tech packs ----------
  @Get('tech-packs') @RequirePermission('dev.techpack.view') listTechPacks(@Query() q: unknown) {
    return this.techPacks.list(parse(S.TechPackListQuery, q));
  }
  @Post('tech-packs') @RequirePermission('dev.techpack.manage') createTechPack(@Body() b: unknown) {
    return this.techPacks.create(parse(S.TechPackIn, b));
  }
  @Get('tech-packs/:id') @RequirePermission('dev.techpack.view') getTechPack(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.techPacks.get(id);
  }
  @Patch('tech-packs/:id') @RequirePermission('dev.techpack.manage') updateTechPack(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
    @Headers('if-match') im?: string,
  ) {
    return this.techPacks.update(id, parse(S.TechPackPatch, b), ifMatch(im));
  }
  @Post('tech-packs/:id/release')
  @HttpCode(200)
  @RequirePermission('dev.techpack.release')
  release(@Param('id', ParseUUIDPipe) id: string) {
    return this.techPacks.release(id);
  }
  @Get('tech-packs/:id/measurements') @RequirePermission('dev.techpack.view') measurements(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.techPacks.measurements(id);
  }
  @Put('tech-packs/:id/measurements') @RequirePermission('dev.techpack.manage') setMeasurements(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
  ) {
    return this.techPacks.setMeasurements(id, parse(S.MeasurementsIn, b));
  }
  @Get('tech-packs/:id/bom') @RequirePermission('dev.techpack.view') bom(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.techPacks.bom(id);
  }
  @Post('tech-packs/:id/bom') @RequirePermission('dev.techpack.manage') addBom(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
  ) {
    return this.techPacks.addBomLine(id, parse(S.BomLineIn, b));
  }
  @Patch('tech-packs/:id/bom/:lineId') @RequirePermission('dev.techpack.manage') updateBom(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @Body() b: unknown,
  ) {
    return this.techPacks.updateBomLine(id, lineId, parse(S.BomLinePatch, b));
  }
  @Delete('tech-packs/:id/bom/:lineId') @RequirePermission('dev.techpack.manage') deleteBom(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
  ) {
    return this.techPacks.deleteBomLine(id, lineId);
  }
  @Post('tech-packs/:id/files') @RequirePermission('dev.techpack.manage') attachTechPackFile(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
  ) {
    return this.techPacks.attachFile(id, parse(S.AttachFileIn, b));
  }

  /** AC-12 helper: evaluate measurements of a style/size against the released tech pack. */
  @Post('measurements/evaluate')
  @HttpCode(200)
  @RequirePermission('dev.techpack.view')
  evaluate(@Body() b: unknown) {
    const v = parse(S.EvaluateIn, b);
    return this.dev.evaluate(v.styleId, v.sizeId, v.measurements);
  }

  // ---------- samples ----------
  @Get('samples') @RequirePermission('dev.sample.view') listSamples(@Query() q: unknown) {
    return this.samples.list(parse(S.SampleListQuery, q));
  }
  @Get('samples/founder-backlog')
  @RequirePermission('dev.sample.review.founder', 'dev.sample.view')
  backlog() {
    return this.samples.founderBacklog();
  }
  @Post('samples') @RequirePermission('dev.sample.manage', 'dev.sample.request') createSample(
    @Body() b: unknown,
  ) {
    return this.samples.create(parse(S.SampleIn, b));
  }
  @Get('samples/:id') @RequirePermission('dev.sample.view') getSample(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.samples.get(id);
  }
  @Patch('samples/:id') @RequirePermission('dev.sample.manage', 'dev.sample.request') updateSample(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
    @Headers('if-match') im?: string,
  ) {
    return this.samples.update(id, parse(S.SamplePatch, b), ifMatch(im));
  }
  @Post('samples/:id/receive')
  @HttpCode(200)
  @RequirePermission('dev.sample.manage', 'dev.sample.request')
  receive(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.samples.receive(id, parse(S.ReceiveIn, b ?? {}));
  }
  @Post('samples/:id/reviews')
  @HttpCode(200)
  @RequirePermission('dev.sample.review.designer', 'dev.sample.review.founder')
  review(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.samples.review(id, parse(S.ReviewIn, b));
  }
  @Post('samples/:id/comments')
  @HttpCode(200)
  @RequirePermission('dev.sample.view')
  comment(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.samples.comment(id, parse(S.CommentIn, b).body);
  }
  @Post('samples/:id/photos') @RequirePermission('dev.sample.manage', 'dev.sample.request') photo(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
  ) {
    return this.samples.addPhoto(id, parse(S.AttachFileIn, b));
  }

  // ---------- bulk approval reversal (§6.2) ----------
  @Post('style-colours/:id/revoke-bulk-approval')
  @HttpCode(200)
  @RequirePermission('dev.bulk_approval.revoke')
  revoke(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.samples.revokeBulkApproval(id, parse(S.RevokeIn, b).note);
  }
}
