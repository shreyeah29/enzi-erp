import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ApiError } from '../api/client.js';
import { renderWithProviders } from '../test/utils.js';
import { DataGrid } from './DataGrid.js';
import { compact, FormDrawer } from './FormDrawer.js';
import { formatDate, formatDateTime, formatMoney, formatNumber, humanize } from './format.js';

describe('format', () => {
  it('formats INR with lakh grouping and dates as DD-MMM-YYYY', () => {
    expect(formatMoney('1234567.5')).toBe('₹12,34,567.50');
    expect(formatNumber(100000)).toBe('1,00,000');
    expect(formatDate('2026-12-04')).toBe('04-Dec-2026');
    expect(formatDate(null)).toBe('');
    expect(formatDateTime('2026-12-04T10:05:00')).toBe('04-Dec-2026 10:05');
    expect(humanize('soft_closed')).toBe('Soft closed');
  });

  it('compact drops blank optional values', () => {
    expect(compact({ a: '', b: ' x ', c: null, d: false, e: 0 })).toEqual({ b: 'x', d: false, e: 0 });
  });
});

describe('DataGrid', () => {
  const rows = [
    { id: '1', code: 'B', qty: 2 },
    { id: '2', code: 'A', qty: 10 },
    { id: '3', code: 'C', qty: 1 },
  ];
  const cols = [
    { key: 'code', header: 'Code' },
    { key: 'qty', header: 'Qty' },
  ];

  it('sorts, searches and activates rows with the keyboard', async () => {
    const onRowClick = vi.fn();
    renderWithProviders(
      <DataGrid label="Things" rows={rows} columns={cols} rowKey={(r) => r.id} onRowClick={onRowClick} />,
    );
    const user = userEvent.setup();
    const table = screen.getByRole('table', { name: 'Things' });
    const firstCell = () => within(table).getAllByRole('row')[1]!.querySelector('td')!.textContent;
    await user.click(within(table).getByRole('button', { name: /Qty/ }));
    expect(firstCell()).toBe('C');
    await user.click(within(table).getByRole('button', { name: /Qty/ }));
    expect(firstCell()).toBe('A');
    await user.type(screen.getByLabelText('Search Things'), 'b');
    expect(within(table).getAllByRole('row')).toHaveLength(2);
    within(table).getAllByRole('row')[1]!.focus();
    await user.keyboard('{Enter}');
    expect(onRowClick).toHaveBeenCalledWith(rows[0]);
  });
});

describe('FormDrawer', () => {
  it('validates with Zod, submits compacted values and shows API field errors', async () => {
    const onSubmit = vi
      .fn()
      .mockRejectedValueOnce(
        new ApiError({
          type: 'x',
          title: 'Request validation failed',
          status: 400,
          code: 'VALIDATION_FAILED',
          errors: [{ field: 'name', message: 'Too long' }],
        }),
      )
      .mockResolvedValueOnce({});
    const onClose = vi.fn();
    renderWithProviders(
      <FormDrawer
        opened
        onClose={onClose}
        title="New thing"
        schema={z.object({ code: z.string().regex(/^[A-Z]+$/, 'Upper-case only') })}
        fields={[
          { name: 'code', label: 'Code', required: true },
          { name: 'name', label: 'Name', required: true },
          { name: 'note', label: 'Note' },
        ]}
        initialValues={{ code: '', name: '', note: '' }}
        onSubmit={onSubmit}
      />,
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Name is required')).toBeTruthy();
    expect(onSubmit).not.toHaveBeenCalled();

    await user.type(screen.getByLabelText(/Code/), 'abc');
    await user.type(screen.getByLabelText(/Name/), 'Thing');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Upper-case only')).toBeTruthy();

    await user.clear(screen.getByLabelText(/Code/));
    await user.type(screen.getByLabelText(/Code/), 'ABC');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Too long')).toBeTruthy();
    expect(screen.getByText('Request validation failed (VALIDATION_FAILED)')).toBeTruthy();
    expect(onSubmit).toHaveBeenLastCalledWith({ code: 'ABC', name: 'Thing' });

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });
});
