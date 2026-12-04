import { Alert, Code, Select, Stack } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import {
  BackButton,
  type Column,
  DataGrid,
  formatDate,
  formatDateTime,
  formatMoney,
  humanize,
  InfoGrid,
  ListPage,
  PageHeader,
  QueryState,
  Section,
  StatusBadge,
} from '../../components/index.js';
import { options } from '../org/hooks.js';
import { type Claim, type ClaimLine, type Topup, type Trip, useHrApi } from './api.js';

const TRIP_STATUSES = ['draft', 'submitted', 'approved', 'rejected', 'cancelled', 'closed'];
const CLAIM_STATUSES = ['draft', 'submitted', 'manager_approved', 'rejected', 'included_in_payroll', 'paid'];

/** Approval decisions happen in the approvals inbox; the document links there while it waits. */
function ApprovalLink({ id, status }: { id: string | null; status: string }) {
  if (!id || status !== 'submitted') return null;
  return (
    <Alert color="yellow">
      Waiting for approval.{' '}
      <Link to="/approvals/$id" params={{ id }}>
        Open the approval request
      </Link>
    </Alert>
  );
}

export function TripsPage() {
  const hr = useHrApi();
  const navigate = useNavigate();
  const [status, setStatus] = useState<string | null>(null);
  const filter = { status: status ?? undefined };
  const q = useQuery({ queryKey: ['hr', 'trips', filter], queryFn: () => hr.trips(filter) });
  const columns: Column<Trip>[] = [
    { key: 'tripNo', header: 'Trip', render: (r) => <Code>{r.tripNo}</Code>, accessor: (r) => r.tripNo },
    { key: 'employeeName', header: 'Employee', accessor: (r) => r.employeeName ?? '' },
    { key: 'purpose', header: 'Purpose' },
    {
      key: 'destination',
      header: 'Destination',
      accessor: (r) => `${r.destinationCity}, ${r.destinationCountry}`,
    },
    {
      key: 'startDate',
      header: 'Dates',
      render: (r) => `${formatDate(r.startDate)} – ${formatDate(r.endDate)}`,
      accessor: (r) => r.startDate,
    },
    {
      key: 'allowanceAmount',
      header: 'Allowance',
      align: 'right',
      render: (r) => formatMoney(r.allowanceAmount, r.currency),
      accessor: (r) => Number(r.allowanceAmount),
    },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];
  return (
    <ListPage
      title="Trips"
      description="Business trips and travel allowances (spec §4.17 W11). Employees raise trips in ENZI Field."
      label="Trips"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={(r) => void navigate({ to: '/people/trips/$id', params: { id: r.id } })}
      filters={
        <Select
          size="xs"
          label="Status"
          placeholder="Any"
          clearable
          data={options(TRIP_STATUSES, humanize)}
          value={status}
          onChange={setStatus}
        />
      }
    />
  );
}

export function TripDetailPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const hr = useHrApi();
  const q = useQuery({ queryKey: ['hr', 'trip', id], queryFn: () => hr.trip(id) });
  const topupColumns: Column<Topup>[] = [
    { key: 'createdAt', header: 'Requested', render: (r) => formatDateTime(r.createdAt) },
    { key: 'reason', header: 'Reason' },
    { key: 'amount', header: 'Amount', align: 'right', accessor: (r) => Number(r.amount) },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];
  return (
    <QueryState query={q}>
      {(t) => (
        <Stack>
          <PageHeader
            title={`Trip ${t.tripNo}`}
            description={`${t.employee.employeeNo} · ${t.employee.fullName} — ${t.purpose}`}
            actions={
              <>
                <StatusBadge status={t.status} />
                <BackButton to="/people/trips" />
              </>
            }
          />
          <ApprovalLink id={t.approvalRequestId} status={t.status} />
          <InfoGrid
            items={[
              ['Destination', `${t.destinationCity}, ${t.destinationCountry}`],
              ['Dates', `${formatDate(t.startDate)} – ${formatDate(t.endDate)}`],
              ['Allowance', formatMoney(t.allowanceAmount, t.currency)],
              ['Approved top-ups', formatMoney(t.approvedTopups, t.currency)],
              ['Cap', formatMoney(t.cap, t.currency)],
              [
                'Claimed',
                t.claimed.map((c) => `${formatMoney(c.total, c.currency)} (${c.claims})`).join(', ') || '0',
              ],
            ]}
            cols={3}
          />
          <Section title="Allowance top-ups">
            <DataGrid
              label="Top-ups"
              rows={t.topups}
              columns={topupColumns}
              rowKey={(r) => r.id}
              searchable={false}
              emptyText="No top-ups requested."
            />
          </Section>
        </Stack>
      )}
    </QueryState>
  );
}

export function ClaimsPage() {
  const hr = useHrApi();
  const navigate = useNavigate();
  const [status, setStatus] = useState<string | null>(null);
  const filter = { status: status ?? undefined };
  const q = useQuery({ queryKey: ['hr', 'claims', filter], queryFn: () => hr.claims(filter) });
  const columns: Column<Claim>[] = [
    { key: 'claimNo', header: 'Claim', render: (r) => <Code>{r.claimNo}</Code>, accessor: (r) => r.claimNo },
    { key: 'employeeName', header: 'Employee', accessor: (r) => r.employeeName ?? '' },
    {
      key: 'claimDate',
      header: 'Date',
      render: (r) => formatDate(r.claimDate),
      accessor: (r) => r.claimDate,
    },
    { key: 'description', header: 'Description' },
    {
      key: 'totalBase',
      header: 'Total',
      align: 'right',
      render: (r) => formatMoney(r.totalBase, r.baseCurrency),
      accessor: (r) => Number(r.totalBase),
    },
    {
      key: 'overAllowanceBase',
      header: 'Over allowance',
      align: 'right',
      render: (r) =>
        Number(r.overAllowanceBase) > 0 ? formatMoney(r.overAllowanceBase, r.baseCurrency) : '',
      accessor: (r) => Number(r.overAllowanceBase),
    },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];
  return (
    <ListPage
      title="Expense claims"
      description="Claims raised in ENZI Field; approvals arrive in the approvals inbox (spec §4.17)."
      label="Expense claims"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={(r) => void navigate({ to: '/people/claims/$id', params: { id: r.id } })}
      filters={
        <Select
          size="xs"
          label="Status"
          placeholder="Any"
          clearable
          data={options(CLAIM_STATUSES, humanize)}
          value={status}
          onChange={setStatus}
        />
      }
    />
  );
}

export function ClaimDetailPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const hr = useHrApi();
  const q = useQuery({ queryKey: ['hr', 'claim', id], queryFn: () => hr.claim(id) });
  return (
    <QueryState query={q}>
      {(c) => {
        const lineColumns: Column<ClaimLine>[] = [
          {
            key: 'spendDate',
            header: 'Date',
            render: (l) => formatDate(l.spendDate),
            accessor: (l) => l.spendDate,
          },
          {
            key: 'category',
            header: 'Category',
            render: (l) => humanize(l.category),
            accessor: (l) => l.category,
          },
          { key: 'description', header: 'Description' },
          {
            key: 'amount',
            header: 'Amount',
            align: 'right',
            render: (l) => formatMoney(l.amount, l.currency),
            accessor: (l) => Number(l.amount),
          },
          {
            key: 'amountBase',
            header: `Amount (${c.baseCurrency})`,
            align: 'right',
            render: (l) => formatMoney(l.amountBase, c.baseCurrency),
            accessor: (l) => Number(l.amountBase),
          },
          { key: 'receipt', header: 'Receipt', accessor: (l) => (l.receiptFileId ? 'Yes' : 'No') },
        ];
        return (
          <Stack>
            <PageHeader
              title={`Claim ${c.claimNo}`}
              description={`${c.employee.employeeNo} · ${c.employee.fullName}`}
              actions={
                <>
                  <StatusBadge status={c.status} />
                  <BackButton to="/people/claims" />
                </>
              }
            />
            <ApprovalLink id={c.approvalRequestId} status={c.status} />
            <InfoGrid
              items={[
                ['Claim date', formatDate(c.claimDate)],
                ['Total', formatMoney(c.totalBase, c.baseCurrency)],
                ['Over allowance', formatMoney(c.overAllowanceBase, c.baseCurrency)],
                [
                  'Trip',
                  c.tripId ? (
                    <Link to="/people/trips/$id" params={{ id: c.tripId }}>
                      Open trip
                    </Link>
                  ) : null,
                ],
              ]}
            />
            <DataGrid
              label="Claim lines"
              rows={c.lines}
              columns={lineColumns}
              rowKey={(l) => l.id}
              searchable={false}
            />
          </Stack>
        );
      }}
    </QueryState>
  );
}
