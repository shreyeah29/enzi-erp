import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { z } from 'zod';
import { ifMatch } from '../../platform/db/sql.js';
import { parse } from '../../platform/http/validation.js';
import { RequirePermission } from '../../platform/iam/permissions.decorator.js';
import { MaterialService } from './material.service.js';
import * as S from './pim.schemas.js';
import { PriceService } from './price.service.js';
import { RangeService } from './range.service.js';
import { SellabilityService } from './sellability.service.js';
import { StyleService } from './style.service.js';

@Controller('admin/pim')
export class PimController {
  constructor(
    @Inject(RangeService) private readonly range: RangeService,
    @Inject(StyleService) private readonly styles: StyleService,
    @Inject(MaterialService) private readonly materials: MaterialService,
    @Inject(PriceService) private readonly prices: PriceService,
    @Inject(SellabilityService) private readonly sellability: SellabilityService,
  ) {}

  // range structure
  @Get('seasons') @RequirePermission('pim.style.view') seasons() {
    return this.range.seasons();
  }
  @Post('seasons') @RequirePermission('pim.range.manage') createSeason(@Body() b: unknown) {
    return this.range.createSeason(parse(S.SeasonIn, b));
  }
  @Get('collections') @RequirePermission('pim.style.view') collections(@Query('seasonId') s?: string) {
    return this.range.collections(s);
  }
  @Post('collections') @RequirePermission('pim.range.manage') createCollection(@Body() b: unknown) {
    return this.range.createCollection(parse(S.CollectionIn, b));
  }
  @Get('drops') @RequirePermission('pim.style.view') drops(@Query('collectionId') c?: string) {
    return this.range.drops(c);
  }
  @Post('drops') @RequirePermission('pim.range.manage') createDrop(@Body() b: unknown) {
    return this.range.createDrop(parse(S.DropIn, b));
  }
  @Get('categories') @RequirePermission('pim.style.view') categories() {
    return this.range.categories();
  }
  @Post('categories') @RequirePermission('pim.range.manage') createCategory(@Body() b: unknown) {
    return this.range.createCategory(parse(S.CategoryIn, b));
  }
  @Get('size-scales') @RequirePermission('pim.style.view') scales() {
    return this.range.sizeScales();
  }
  @Post('size-scales') @RequirePermission('pim.range.manage') createScale(@Body() b: unknown) {
    return this.range.createSizeScale(parse(S.SizeScaleIn, b));
  }
  @Get('colours') @RequirePermission('pim.style.view') colours() {
    return this.range.colours();
  }
  @Post('colours') @RequirePermission('pim.range.manage') createColour(@Body() b: unknown) {
    return this.range.createColour(parse(S.ColourIn, b));
  }

  // styles
  @Get('styles')
  @RequirePermission('pim.style.view')
  list(@Query() q: unknown) {
    return this.styles.list(
      parse(
        z.object({
          search: z.string().optional(),
          status: z.string().optional(),
          seasonId: z.uuid().optional(),
          categoryId: z.uuid().optional(),
          limit: z.coerce.number().int().max(1000).optional(),
        }),
        q,
      ),
    );
  }
  @Post('styles') @RequirePermission('pim.style.manage') create(@Body() b: unknown) {
    return this.styles.create(parse(S.StyleIn, b));
  }
  @Get('styles/:id') @RequirePermission('pim.style.view') get(@Param('id', ParseUUIDPipe) id: string) {
    return this.styles.get(id);
  }
  @Patch('styles/:id')
  @RequirePermission('pim.style.manage')
  update(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown, @Headers('if-match') v?: string) {
    return this.styles.update(id, parse(S.StylePatch, b), ifMatch(v));
  }
  @Post('styles/:id/colours') @RequirePermission('pim.style.manage') addColour(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
  ) {
    return this.styles.addColour(id, parse(S.StyleColourIn, b));
  }
  @Post('styles/:id/actions/:action')
  @HttpCode(200)
  @RequirePermission('pim.style.manage')
  action(@Param('id', ParseUUIDPipe) id: string, @Param('action') action: string) {
    const a = parse(z.enum(['start_development', 'activate', 'discontinue', 'reopen']), action);
    return this.styles.transition(id, a);
  }
  @Get('styles/:id/completeness') @RequirePermission('pim.style.view') async completeness(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return { missing: await this.styles.completeness(id) };
  }
  @Get('styles/:id/similar') @RequirePermission('pim.style.view') similar(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.styles.similar(id);
  }
  @Post('styles/:id/similar') @HttpCode(200) @RequirePermission('pim.style.manage') setSimilar(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
  ) {
    return this.styles.setSimilar(id, parse(z.object({ styleIds: z.array(z.uuid()).max(20) }), b).styleIds);
  }
  @Patch('skus/:id')
  @RequirePermission('pim.style.manage')
  updateSku(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown, @Headers('if-match') v?: string) {
    return this.styles.updateSku(id, parse(S.SkuPatch, b), ifMatch(v));
  }
  @Post('skus/:id/barcodes') @RequirePermission('pim.style.manage') addBarcode(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
  ) {
    return this.styles.addBarcode(id, parse(S.BarcodeIn, b));
  }
  @Get('barcodes/:value') @RequirePermission('pim.style.view') byBarcode(@Param('value') v: string) {
    return this.styles.skuByBarcode(v);
  }

  // materials
  @Get('materials') @RequirePermission('pim.style.view') materialsList(@Query() q: unknown) {
    return this.materials.list(
      parse(z.object({ type: z.string().optional(), search: z.string().optional() }), q),
    );
  }
  @Post('materials') @RequirePermission('pim.material.manage') createMaterial(@Body() b: unknown) {
    return this.materials.create(parse(S.MaterialIn, b));
  }
  @Get('materials/:id') @RequirePermission('pim.style.view') material(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.materials.get(id);
  }
  @Patch('materials/:id')
  @RequirePermission('pim.material.manage')
  updateMaterial(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() b: unknown,
    @Headers('if-match') v?: string,
  ) {
    return this.materials.update(id, parse(S.MaterialPatch, b), ifMatch(v));
  }
  @Get('technologies') @RequirePermission('pim.style.view') technologies() {
    return this.materials.technologies();
  }

  // prices
  @Get('price-lists') @RequirePermission('pim.price.view') priceLists() {
    return this.prices.lists();
  }
  @Get('price-changes') @RequirePermission('pim.price.view') priceChanges(@Query('status') s?: string) {
    return this.prices.listChanges(s);
  }
  @Post('price-changes') @RequirePermission('pim.price.propose') propose(@Body() b: unknown) {
    return this.prices.propose(parse(S.PriceChangeIn, b));
  }
  @Get('price-changes/:id') @RequirePermission('pim.price.view') priceChange(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.prices.get(id);
  }
  @Get('prices/:skuId')
  @RequirePermission('pim.price.view')
  price(@Param('skuId', ParseUUIDPipe) skuId: string, @Query() q: unknown) {
    const f = parse(
      z.object({
        at: z.iso.datetime({ offset: true }).optional(),
        member: z.enum(['true', 'false']).optional(),
      }),
      q,
    );
    return this.prices.priceFor(skuId, f.at ? new Date(f.at) : new Date(), { member: f.member === 'true' });
  }
  @Get('sellable/:skuId') @RequirePermission('pim.price.view') sellable(
    @Param('skuId', ParseUUIDPipe) skuId: string,
  ) {
    return this.sellability.assertSellable(skuId);
  }

  // reports
  @Get('reports/sku-matrix') @RequirePermission('pim.style.view') matrix(@Query('seasonId') s?: string) {
    return this.styles.skuMatrix({ seasonId: s });
  }
  @Get('reports/completeness') @RequirePermission('pim.style.view') completenessReport() {
    return this.styles.completenessReport();
  }
  @Get('reports/price-list/:code') @RequirePermission('pim.report.export') priceExport(
    @Param('code') c: string,
  ) {
    return this.prices.export(c);
  }
}
