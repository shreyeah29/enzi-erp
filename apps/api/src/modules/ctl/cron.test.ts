import { describe, expect, it } from 'vitest';
import { parseCron, previousSlot, tzOffsetMinutes } from './cron.js';

const IST = 'Asia/Kolkata';
const epoch = new Date('2000-01-01T00:00:00Z');

describe('cron', () => {
  it('parses lists, ranges and steps and rejects bad input', () => {
    const c = parseCron('*/15 7,19 1-5 * 1-5');
    expect([...c.minute]).toEqual([0, 15, 30, 45]);
    expect([...c.hour]).toEqual([7, 19]);
    expect(c.dom.size).toBe(5);
    expect(parseCron('0 7 * * 7').dow.has(0)).toBe(true);
    for (const bad of ['0 7 * *', '60 7 * * *', '0 24 * * *', 'x 7 * * *', '0 7 0 * *', '5-1 * * * *'])
      expect(() => parseCron(bad), bad).toThrow();
  });

  it('IST is UTC+05:30', () => {
    expect(tzOffsetMinutes(IST, new Date('2026-12-07T00:00:00Z'))).toBe(330);
  });

  it('finds the latest daily 07:00 IST slot at or before an instant', () => {
    const daily = parseCron('0 7 * * *');
    // 2026-12-07 07:05 IST = 01:35Z
    expect(previousSlot(daily, IST, new Date('2026-12-07T01:35:00Z'), epoch)?.toISOString()).toBe(
      '2026-12-07T01:30:00.000Z',
    );
    // 06:59 IST: the slot is yesterday's
    expect(previousSlot(daily, IST, new Date('2026-12-07T01:29:00Z'), epoch)?.toISOString()).toBe(
      '2026-12-06T01:30:00.000Z',
    );
    // exactly 07:00 counts
    expect(previousSlot(daily, IST, new Date('2026-12-07T01:30:00Z'), epoch)?.toISOString()).toBe(
      '2026-12-07T01:30:00.000Z',
    );
    // nothing after the last slot already handled
    expect(
      previousSlot(daily, IST, new Date('2026-12-07T05:00:00Z'), new Date('2026-12-07T01:30:00Z')),
    ).toBeNull();
  });

  it('weekly Monday 07:00 IST and monthly slots', () => {
    const weekly = parseCron('0 7 * * 1');
    // Wed 2026-12-09 → Mon 2026-12-07
    expect(previousSlot(weekly, IST, new Date('2026-12-09T10:00:00Z'), epoch)?.toISOString()).toBe(
      '2026-12-07T01:30:00.000Z',
    );
    const monthly = parseCron('30 6 1 * *');
    expect(previousSlot(monthly, IST, new Date('2026-12-20T00:00:00Z'), epoch)?.toISOString()).toBe(
      '2026-12-01T01:00:00.000Z',
    );
  });
});
