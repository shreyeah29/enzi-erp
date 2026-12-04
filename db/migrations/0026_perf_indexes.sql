-- 0026 Performance indexes found by the M5 performance tests (spec §15 "Performance", perf/ and
-- docs/operations/PERFORMANCE_TEST_PLAN.md).
--
-- 1. intg.idempotency_key: every request that carries an Idempotency-Key (every POS write, checkout, store and
--    field writes) first runs `DELETE ... WHERE created_at < now() - interval '24 hours'`. Without an index that is a
--    sequential scan of the whole 24-hour window of keys (and their stored response bodies), so every write got
--    slower as the day went on: about 160 ms per request at 65k keys, and checkout could not hold 50 req/s.
-- 2. pim.price_list_item: the price-in-force lookup (POS and storefront pricing) matches `sku_id = $sku OR
--    style_colour_id = $colourway`. The only lookup index leads with price_list_id then style_colour_id, so the OR
--    fell back to a sequential scan of the price list, growing with every SKU and every price change.
CREATE INDEX IF NOT EXISTS idempotency_key_created_at ON intg.idempotency_key (created_at);

CREATE INDEX IF NOT EXISTS price_list_item_sku ON pim.price_list_item (sku_id, valid_from)
  WHERE sku_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS price_list_item_style_colour ON pim.price_list_item (style_colour_id, valid_from)
  WHERE style_colour_id IS NOT NULL;
