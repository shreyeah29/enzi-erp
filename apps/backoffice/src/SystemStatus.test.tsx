import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SystemStatus } from './SystemStatus.js';

const renderWithClient = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <SystemStatus />
    </QueryClientProvider>,
  );

afterEach(() => vi.unstubAllGlobals());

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
    renderWithClient();
    expect(await screen.findByText('Healthy (v1.2.3)')).toBeTruthy();
    expect(screen.getByText('Up, schema 0001')).toBeTruthy();
  });

  it('shows an alert when the response breaks the contract', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ hello: 'world' }));
    renderWithClient();
    expect(await screen.findByRole('alert')).toBeTruthy();
  });
});
