import { Body, Controller, Get, HttpCode, Inject, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { parse } from '../../platform/http/validation.js';
import { RequirePermission } from '../../platform/iam/permissions.decorator.js';
import { StyleService } from '../pim/index.js';
import { AdjustmentService } from './adjustment.service.js';
import * as S from './inv.schemas.js';
import { StockService } from './stock.service.js';
import { TransferService } from './transfer.service.js';

interface SkuInfo {
  id: string;
  skuCode: string;
  styleName: string;
  colourName: string;
  sizeCode: string;
  barcode: string | null;
}

/**
 * ENZI Store surface for INV (spec §8.2 POS row: `/transfers/incoming`, `/adjustment-requests`; §10.4 Store ops).
 * Thin routes over the INV services, which keep the permission and scope checks (store staff hold
 * `inv.transfer.receive` and `inv.transfer.view` at their store; adjustment requests need `inv.adjustment.request`,
 * held by the Store Manager). Receipt is the AC-31 flow: the scanned quantities are submitted once and differences
 * raise a `stock_difference` exception for HO. Transfer and adjustment lines carry SKU code, names and barcode so the
 * store can match scans on the device.
 */
@Controller('store')
export class InvStoreController {
  constructor(
    @Inject(TransferService) private readonly transfers: TransferService,
    @Inject(AdjustmentService) private readonly adjustments: AdjustmentService,
    @Inject(StockService) private readonly stock: StockService,
    @Inject(StyleService) private readonly styles: StyleService,
  ) {}

  private async withSkus<T extends { lines: Record<string, unknown>[] }>(doc: T) {
    const ids = [...new Set(doc.lines.map((l) => l.skuId).filter((x): x is string => typeof x === 'string'))];
    const info = new Map(((await this.styles.skuInfo(ids)) as unknown as SkuInfo[]).map((i) => [i.id, i]));
    return {
      ...doc,
      lines: doc.lines.map((l) => {
        const i = typeof l.skuId === 'string' ? info.get(l.skuId) : undefined;
        return {
          ...l,
          skuCode: i?.skuCode ?? null,
          styleName: i?.styleName ?? null,
          colourName: i?.colourName ?? null,
          sizeCode: i?.sizeCode ?? null,
          barcode: i?.barcode ?? null,
        };
      }),
    };
  }

  /** Transfers dispatched to the store and waiting to be received. */
  @Get('transfers/incoming') @RequirePermission('inv.transfer.receive') async incoming(@Query() q: unknown) {
    const v = parse(S.StoreLocationQuery, q);
    const rows = (await this.transfers.list({
      status: 'dispatched',
      locationId: v.locationId,
      limit: v.limit,
    })) as { toLocationId: string }[];
    return rows.filter((t) => t.toLocationId === v.locationId);
  }

  @Get('transfers/:id') @RequirePermission('inv.transfer.view') async transfer(
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.withSkus(await this.transfers.get(id));
  }

  /** Submit the scanned quantities (AC-31). Idempotency-Key required, like every `/store/*` POST. */
  @Post('transfers/:id/receive')
  @HttpCode(200)
  @RequirePermission('inv.transfer.receive')
  async receive(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.withSkus(await this.transfers.receive(id, parse(S.ReceiveIn, b)));
  }

  @Get('adjustment-requests') @RequirePermission('inv.adjustment.view') adjustmentList(@Query() q: unknown) {
    const v = parse(S.StoreLocationQuery, q);
    return this.adjustments.list({ locationId: v.locationId, limit: v.limit });
  }

  /** Request a stock adjustment from the store; it goes to STOCK_ADJUSTMENT approval by HO (AC-24). */
  @Post('adjustment-requests')
  @RequirePermission('inv.adjustment.request')
  async requestAdjustment(@Body() b: unknown) {
    const v = parse(S.StoreAdjustmentIn, b);
    const lines: S.AdjustmentIn['lines'] = [];
    for (const l of v.lines)
      lines.push({
        skuId: l.skuId ?? (await this.stock.skuByBarcode(l.barcode!)),
        stockStatus: l.stockStatus,
        qtyDelta: String(l.qtyDelta),
        ...(l.note ? { note: l.note } : {}),
      });
    return this.withSkus(
      await this.adjustments.request({
        locationId: v.locationId,
        reasonCode: v.reasonCode,
        ...(v.note ? { note: v.note } : {}),
        lines,
      }),
    );
  }
}
