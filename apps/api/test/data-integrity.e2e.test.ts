import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NumberingService } from '../src/platform/numbering/numbering.service.js';
import { Harness } from './support/harness.js';

/**
 * Data-integrity suite (spec §15 "Data integrity", run every release): ledger rebuild = balances, journals
 * balance, gap-free numbering under concurrency. It runs in the serial project, after every other test file, so
 * it checks the ledgers that the whole suite has written.
 */
const h = new Harness();
beforeAll(() => h.start());
afterAll(() => h.stop());

describe('data integrity', () => {
  it('stock ledger rebuild equals stored balances (every balance key)', async () => {
    await h.drainEvents();
    const mismatches = await h.db.query<Record<string, unknown>>(
      `WITH ledger AS (
         SELECT item_type, coalesce(sku_id, material_id) AS item_id, location_id, bin_id, stock_status,
                owner_legal_entity_id, sum(qty) AS qty
           FROM inv.stock_movement
          GROUP BY 1, 2, 3, 4, 5, 6),
       bal AS (
         SELECT item_type, coalesce(sku_id, material_id) AS item_id, location_id, bin_id, stock_status,
                owner_legal_entity_id, qty_on_hand AS qty
           FROM inv.stock_balance)
       SELECT coalesce(l.item_id, b.item_id) AS item_id, l.qty AS ledger_qty, b.qty AS balance_qty
         FROM ledger l
         FULL JOIN bal b USING (item_type, item_id, location_id, bin_id, stock_status, owner_legal_entity_id)
        WHERE coalesce(l.qty, 0) <> coalesce(b.qty, 0)
        LIMIT 20`,
    );
    expect(mismatches).toEqual([]);
  });

  it('every posted journal balances (debits = credits)', async () => {
    const unbalanced = await h.db.query<Record<string, unknown>>(
      `SELECT j.id, j.journal_no, sum(l.debit) AS dr, sum(l.credit) AS cr
         FROM fin.journal_entry j JOIN fin.journal_line l ON l.journal_id = j.id
        WHERE j.status IN ('posted', 'reversed')
        GROUP BY j.id, j.journal_no
       HAVING sum(l.debit) <> sum(l.credit)
        LIMIT 20`,
    );
    expect(unbalanced).toEqual([]);
  });

  it('a gap-free series stays gap-free and unique under 100 parallel allocations', async () => {
    const f = await h.org();
    await h.series('TEST_PAR', f.legalEntities.in, 'PX', { gapFree: true });
    const n = h.app.get(NumberingService);
    const numbers = await Promise.all(
      Array.from({ length: 100 }, () =>
        h.db.tx(() => n.next('TEST_PAR', { legalEntityId: f.legalEntities.in, date: '2026-06-01' })),
      ),
    );
    const seq = numbers.map((x) => Number(x.split('-').pop())).sort((a, b) => a - b);
    expect(new Set(numbers).size).toBe(100);
    expect(seq).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
  });
});
