import { screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { renderWithProviders } from '../../test/utils.js';
import { SystemStatus } from './SystemStatus.js';

describe('SystemStatus', () => {
  it('shows API and database health', async () => {
    vi.stubGlobal('fetch', async () =>
      Response.json({
        status: 'ok',
        service: 'enzi-api',
        version: '1.2.3',
        time: new Date().toISOString(),
        checks: { database: { status: 'up', latencyMs: 1, schemaVersion: '0001' } },
      }),
    );
    renderWithProviders(<SystemStatus />);
    expect(await screen.findByText('Healthy (v1.2.3)')).toBeTruthy();
    expect(screen.getByText('Up, schema 0001')).toBeTruthy();
  });

  it('shows an alert when the response breaks the contract', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ hello: 'world' }));
    renderWithProviders(<SystemStatus />);
    expect(await screen.findByRole('alert')).toBeTruthy();
  });
});
