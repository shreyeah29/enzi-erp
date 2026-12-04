import { Alert, Button, Code, Stack, Text } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { useAuth } from '../../auth/AuthProvider.js';
import {
  BackButton,
  type Column,
  DataGrid,
  FormDrawer,
  formatDate,
  formatDateTime,
  humanize,
  InfoGrid,
  ListPage,
  notifySuccess,
  PageHeader,
  QueryState,
  shortId,
  StatusBadge,
  useAction,
  useConfirm,
} from '../../components/index.js';
import { useInvalidate } from '../org/hooks.js';
import {
  type Transfer,
  type TransferDetail,
  type TransferLine,
  TRANSFER_STATUSES,
  useInvApi,
} from './api.js';
import { LocationFilter, signed, StatusFilter, useLocationLabel, useReasonOptions } from './shared.js';

export function TransfersPage() {
  const inv = useInvApi();
  const { can } = useAuth();
  const navigate = useNavigate();
  const loc = useLocationLabel();
  const [status, setStatus] = useState<string | null>(null);
  const [locationId, setLocationId] = useState<string | null>(null);
  const filter = { status: status ?? undefined, locationId: locationId ?? undefined };
  const q = useQuery({ queryKey: ['inv', 'transfers', filter], queryFn: () => inv.transfers(filter) });
  const columns: Column<Transfer>[] = [
    {
      key: 'transferNo',
      header: 'Transfer',
      render: (r) => <Code>{r.transferNo}</Code>,
      accessor: (r) => r.transferNo,
    },
    {
      key: 'transferType',
      header: 'Type',
      render: (r) => humanize(r.transferType),
      accessor: (r) => r.transferType,
    },
    { key: 'from', header: 'From', accessor: (r) => loc(r.fromLocationId) },
    { key: 'to', header: 'To', accessor: (r) => loc(r.toLocationId) },
    {
      key: 'plannedDispatchDate',
      header: 'Planned dispatch',
      render: (r) => formatDate(r.plannedDispatchDate),
      accessor: (r) => r.plannedDispatchDate,
    },
    {
      key: 'createdAt',
      header: 'Created',
      render: (r) => formatDate(r.createdAt),
      accessor: (r) => r.createdAt,
    },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];
  return (
    <ListPage
      title="Transfers"
      actions={
        can('inv.transfer.create') && (
          <Button size="xs" onClick={() => void navigate({ to: '/inventory/transfers/new' })}>
            New transfer
          </Button>
        )
      }
      description="Stock transfers between the warehouse and stores (spec §5.10.3)."
      label="Transfers"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={(r) => void navigate({ to: '/inventory/transfers/$id', params: { id: r.id } })}
      filters={
        <>
          <StatusFilter statuses={TRANSFER_STATUSES} value={status} onChange={setStatus} />
          <LocationFilter value={locationId} onChange={setLocationId} />
        </>
      }
    />
  );
}

export function TransferDetailPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const inv = useInvApi();
  const q = useQuery({ queryKey: ['inv', 'transfer', id], queryFn: () => inv.transfer(id) });
  return <QueryState query={q}>{(t) => <TransferView t={t} />}</QueryState>;
}

function TransferView({ t }: { t: TransferDetail }) {
  const inv = useInvApi();
  const { can } = useAuth();
  const confirm = useConfirm();
  const invalidate = useInvalidate();
  const loc = useLocationLabel();
  const reasons = useReasonOptions('discrepancy');
  const [receiving, setReceiving] = useState(false);
  const [resolving, setResolving] = useState(false);
  const allowed = new Set(t.allowedActions);
  const act = useAction(
    (a: 'approve' | 'cancel' | 'pick' | 'dispatch' | 'close') => inv.transferAction(t.id, a),
    {
      success: (r) => `Transfer ${r.transferNo} is now ${humanize(r.status).toLowerCase()}.`,
      invalidate: [['inv']],
    },
  );
  const button = (
    a: 'approve' | 'cancel' | 'pick' | 'dispatch' | 'close',
    label: string,
    perm: string,
    danger = false,
  ) =>
    allowed.has(a) &&
    can(perm) && (
      <Button
        size="xs"
        color={danger ? 'red' : undefined}
        variant={danger ? 'light' : 'filled'}
        loading={act.isPending && act.variables === a}
        onClick={async () => {
          if (
            danger &&
            !(await confirm({
              title: `${label} ${t.transferNo}?`,
              message: 'This cannot be undone.',
              danger: true,
            }))
          )
            return;
          act.mutate(a);
        }}
      >
        {label}
      </Button>
    );

  const hasVariance = t.lines.some((l) => (l.qtyVariance ?? 0) !== 0 && !l.varianceResolved);
  const columns: Column<TransferLine>[] = [
    { key: 'lineNo', header: '#', align: 'right' },
    { key: 'sku', header: 'SKU', accessor: (l) => shortId(l.skuId) },
    { key: 'qtyRequested', header: 'Requested', align: 'right' },
    { key: 'qtyPicked', header: 'Picked', align: 'right', accessor: (l) => l.qtyPicked ?? '' },
    { key: 'qtyDispatched', header: 'Dispatched', align: 'right', accessor: (l) => l.qtyDispatched ?? '' },
    { key: 'qtyReceived', header: 'Received', align: 'right', accessor: (l) => l.qtyReceived ?? '' },
    {
      key: 'qtyVariance',
      header: 'Variance',
      align: 'right',
      render: (l) => (
        <Text fz="sm" c={(l.qtyVariance ?? 0) !== 0 ? 'red' : undefined}>
          {signed(l.qtyVariance)}
        </Text>
      ),
      accessor: (l) => l.qtyVariance ?? 0,
    },
    { key: 'varianceResolved', header: 'Resolved', accessor: (l) => (l.varianceResolved ? 'Yes' : '') },
  ];

  return (
    <Stack>
      <PageHeader
        title={`Transfer ${t.transferNo}`}
        description={`${loc(t.fromLocationId)} → ${loc(t.toLocationId)} · ${humanize(t.transferType)}`}
        actions={
          <>
            <StatusBadge status={t.status} />
            {button('approve', 'Approve', 'inv.transfer.approve')}
            {button('pick', 'Start picking', 'inv.transfer.dispatch')}
            {button('dispatch', 'Dispatch', 'inv.transfer.dispatch')}
            {allowed.has('receive') && can('inv.transfer.receive') && (
              <Button size="xs" onClick={() => setReceiving(true)}>
                Receive
              </Button>
            )}
            {allowed.has('resolve') && can('inv.transfer.resolve') && (
              <Button size="xs" color="orange" onClick={() => setResolving(true)}>
                Resolve variance
              </Button>
            )}
            {button('close', 'Close', 'inv.transfer.receive')}
            {button('cancel', 'Cancel transfer', 'inv.transfer.approve', true)}
            <BackButton to="/inventory/transfers" />
          </>
        }
      />
      <InfoGrid
        items={[
          ['Planned dispatch', formatDate(t.plannedDispatchDate)],
          ['Approved', formatDateTime(t.approvedAt)],
          ['Dispatched', formatDateTime(t.dispatchedAt)],
          ['Received', formatDateTime(t.receivedAt)],
        ]}
      />
      {hasVariance && t.status === 'received_with_variance' && (
        <Alert color="orange">
          Received quantities differ from the dispatch. Resolve the variance to close.
        </Alert>
      )}
      <DataGrid
        label="Transfer lines"
        rows={t.lines}
        columns={columns}
        rowKey={(l) => l.id}
        searchable={false}
      />
      {t.note && (
        <Text fz="sm" c="dimmed">
          Note: {t.note}
        </Text>
      )}
      <FormDrawer
        opened={receiving}
        onClose={() => setReceiving(false)}
        title={`Receive ${t.transferNo}`}
        intro={
          <Text fz="sm">Enter the quantity received per line. It defaults to the dispatched quantity.</Text>
        }
        fields={t.lines.map((l) => ({
          name: l.skuId,
          label: `Line ${l.lineNo} · SKU ${shortId(l.skuId)}`,
          kind: 'number' as const,
          min: 0,
          required: true,
        }))}
        initialValues={Object.fromEntries(t.lines.map((l) => [l.skuId, l.qtyDispatched ?? l.qtyRequested]))}
        submitLabel="Receive"
        onSubmit={async (v) => {
          const scans = t.lines.map((l) => ({ skuId: l.skuId, qty: Number(v[l.skuId] ?? 0) }));
          const r = await inv.receiveTransfer(t.id, scans);
          notifySuccess(`Transfer ${r.transferNo} is now ${humanize(r.status).toLowerCase()}.`);
          await invalidate(['inv']);
        }}
      />
      <FormDrawer
        opened={resolving}
        onClose={() => setResolving(false)}
        title={`Resolve variance on ${t.transferNo}`}
        fields={[
          reasons.length
            ? { name: 'reasonCode', label: 'Reason', kind: 'select', options: reasons, required: true }
            : { name: 'reasonCode', label: 'Reason code', required: true, uppercase: true },
          { name: 'note', label: 'Note', kind: 'textarea', required: true },
        ]}
        initialValues={{ reasonCode: '', note: '' }}
        submitLabel="Resolve"
        onSubmit={async (v) => {
          await inv.resolveTransferVariance(t.id, { reasonCode: String(v.reasonCode), note: String(v.note) });
          notifySuccess(`Variance on ${t.transferNo} resolved.`);
          await invalidate(['inv']);
        }}
      />
    </Stack>
  );
}
