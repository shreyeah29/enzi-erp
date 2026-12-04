import { Alert, Badge, Button, Center, Group, Loader, Stack, Text, Title } from '@mantine/core';
import type { UseQueryResult } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { describeError } from './notify.js';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** DD-MMM-YYYY (spec §12.1 locale). Accepts `YYYY-MM-DD` or an ISO timestamp. */
export function fmtDate(v: string | null | undefined): string {
  if (!v) return '—';
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v);
  if (!m) return v;
  return `${m[3]}-${MONTHS[Number(m[2]) - 1]}-${m[1]}`;
}

export function fmtTime(v: string | null | undefined): string {
  if (!v) return '—';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? v : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/** Amount with lakh grouping for INR (spec §12.1), two decimals otherwise. */
export function fmtMoney(amount: string | number | null | undefined, currency?: string): string {
  if (amount === null || amount === undefined || amount === '') return '—';
  const n = Number(amount);
  const locale = currency === 'INR' ? 'en-IN' : 'en-GB';
  const s = n.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return currency ? `${currency} ${s}` : s;
}

/** Today in the device's time zone as YYYY-MM-DD. */
export function today(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const COLORS: Record<string, string> = {
  planned: 'gray',
  draft: 'gray',
  pending: 'yellow',
  in_progress: 'blue',
  in_production: 'blue',
  submitted: 'indigo',
  approved: 'green',
  manager_approved: 'green',
  pass: 'green',
  done: 'green',
  closed: 'gray',
  paid: 'green',
  ex_factory: 'green',
  included_in_payroll: 'teal',
  fail: 'red',
  rejected: 'red',
  late: 'red',
  cancelled: 'gray',
};

export function StatusBadge({ status }: { status: string }) {
  return (
    <Badge color={COLORS[status] ?? 'gray'} variant="light">
      {status.replace(/_/g, ' ')}
    </Badge>
  );
}

export function PageTitle({ title, action }: { title: string; action?: ReactNode }) {
  return (
    <Group justify="space-between" mb="sm" wrap="nowrap">
      <Title order={1} fz="h3">
        {title}
      </Title>
      {action}
    </Group>
  );
}

/** Loading and error states for a query; errors name the problem code and offer a retry (no dead ends). */
export function QueryState<T>({ q, children }: { q: UseQueryResult<T>; children: (data: T) => ReactNode }) {
  if (q.isPending)
    return (
      <Center py="xl">
        <Loader aria-label="Loading" />
      </Center>
    );
  if (q.isError) {
    const d = describeError(q.error);
    return (
      <Alert color="red" role="alert" title={d.code ? `${d.title} (${d.code})` : d.title}>
        <Stack gap="xs">
          {d.message && <Text fz="sm">{d.message}</Text>}
          <Button size="xs" variant="light" onClick={() => void q.refetch()}>
            Try again
          </Button>
        </Stack>
      </Alert>
    );
  }
  return <>{children(q.data)}</>;
}

/** Inline error for a failed action, with the problem title and code. */
export function ActionError({ error }: { error: unknown }) {
  if (!error) return null;
  const d = describeError(error);
  return (
    <Alert color="red" role="alert" title={d.code ? `${d.title} (${d.code})` : d.title}>
      {d.message || 'Nothing was lost. Fix the problem or retry; a retry is applied only once.'}
    </Alert>
  );
}
