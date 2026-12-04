import { Alert, Badge, Button, Center, Group, Loader, Stack, Text, TextInput, Title } from '@mantine/core';
import type { UseQueryResult } from '@tanstack/react-query';
import { type FormEvent, type ReactNode, useState } from 'react';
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
  open: 'green',
  closing: 'yellow',
  reconciled: 'teal',
  cart: 'blue',
  completed: 'green',
  declined: 'red',
  voided: 'gray',
  abandoned: 'gray',
  picked: 'green',
  short: 'red',
  resaleable: 'green',
  damaged: 'orange',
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

/** Rupees with lakh grouping and two decimals, e.g. ₹1,23,456.50 (spec §12.1 locale). */
export function rupees(amount: string | number | null | undefined): string {
  if (amount === null || amount === undefined || amount === '') return '—';
  const n = Number(amount);
  const s = Math.abs(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${n < 0 ? '-' : ''}₹${s}`;
}

/** True when an amount the API sends as a decimal string is zero. */
export const isZero = (v: string | number | null | undefined) => Math.abs(Number(v ?? 0)) < 0.005;

/**
 * Scanner-first input (spec §10.2, §12.1): USB scanners are keyboard wedges that type the code and press Enter, so a
 * text field that submits on Enter takes both scans and typed codes. The field clears after each scan.
 */
export function ScanInput({
  label,
  onScan,
  busy,
  autoFocus,
  placeholder,
  button = 'Add',
}: {
  label: string;
  onScan: (code: string) => void | Promise<unknown>;
  busy?: boolean;
  autoFocus?: boolean;
  placeholder?: string;
  button?: string;
}) {
  const [value, setValue] = useState('');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const code = value.trim();
    if (!code) return;
    setValue('');
    void onScan(code);
  };
  return (
    <form onSubmit={submit}>
      <Group align="flex-end" wrap="nowrap" gap="xs">
        <TextInput
          label={label}
          placeholder={placeholder}
          value={value}
          onChange={(e) => setValue(e.currentTarget.value)}
          autoFocus={autoFocus}
          autoComplete="off"
          style={{ flex: 1 }}
        />
        <Button type="submit" loading={busy} disabled={!value.trim()}>
          {button}
        </Button>
      </Group>
    </form>
  );
}
