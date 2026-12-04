import { Alert, Button, Code, Stack, Text } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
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
} from '../../components/index.js';
import { useInvalidate } from '../org/hooks.js';
import { type Adjustment, type AdjustmentDetail, type AdjustmentLine, useInvApi } from './api.js';
import { LocationFilter, signed, StatusFilter, useLocationLabel } from './shared.js';

const ADJ_STATUSES = ['requested', 'approved', 'posted', 'rejected'];

export function AdjustmentsPage() {
  const inv = useInvApi();
  const { can } = useAuth();
  const navigate = useNavigate();
  const loc = useLocationLabel();
  const [status, setStatus] = useState<string | null>(null);
  const [locationId, setLocationId] = useState<string | null>(null);
  const filter = { status: status ?? undefined, locationId: locationId ?? undefined };
  const q = useQuery({ queryKey: ['inv', 'adjustments', filter], queryFn: () => inv.adjustments(filter) });
  const columns: Column<Adjustment>[] = [
    {
      key: 'adjustmentNo',
      header: 'Adjustment',
      render: (r) => <Code>{r.adjustmentNo}</Code>,
      accessor: (r) => r.adjustmentNo,
    },
    { key: 'location', header: 'Location', accessor: (r) => loc(r.locationId) },
    { key: 'note', header: 'Note', accessor: (r) => r.note ?? '' },
    {
      key: 'createdAt',
      header: 'Requested',
      render: (r) => formatDate(r.createdAt),
      accessor: (r) => r.createdAt,
    },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];
  return (
    <ListPage
      title="Stock adjustments"
      actions={
        can('inv.adjustment.request') && (
          <Button size="xs" onClick={() => void navigate({ to: '/inventory/adjustments/new' })}>
            Request adjustment
          </Button>
        )
      }
      description="Adjustment requests from stores and the warehouse; HO approval posts them (spec §6.12)."
      label="Adjustments"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={(r) => void navigate({ to: '/inventory/adjustments/$id', params: { id: r.id } })}
      filters={
        <>
          <StatusFilter statuses={ADJ_STATUSES} value={status} onChange={setStatus} />
          <LocationFilter value={locationId} onChange={setLocationId} />
        </>
      }
    />
  );
}

export function AdjustmentDetailPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const inv = useInvApi();
  const q = useQuery({ queryKey: ['inv', 'adjustment', id], queryFn: () => inv.adjustment(id) });
  return <QueryState query={q}>{(a) => <AdjustmentView a={a} />}</QueryState>;
}

function AdjustmentView({ a }: { a: AdjustmentDetail }) {
  const inv = useInvApi();
  const { can } = useAuth();
  const loc = useLocationLabel();
  const invalidate = useInvalidate();
  const [rejecting, setRejecting] = useState(false);
  const allowed = new Set(a.allowedActions);
  const approve = useAction(() => inv.approveAdjustment(a.id), {
    success: (r) => `Adjustment ${r.adjustmentNo} is now ${humanize(r.status).toLowerCase()}.`,
    invalidate: [['inv'], ['approvals']],
  });
  const post = useAction(() => inv.postAdjustment(a.id), {
    success: (r) => `Adjustment ${r.adjustmentNo} posted.`,
    invalidate: [['inv']],
  });
  const columns: Column<AdjustmentLine>[] = [
    { key: 'lineNo', header: '#', align: 'right' },
    {
      key: 'item',
      header: 'Item',
      accessor: (l) => (l.skuId ? `SKU ${shortId(l.skuId)}` : `Material ${shortId(l.materialId)}`),
    },
    { key: 'stockStatus', header: 'Status', render: (l) => <StatusBadge status={l.stockStatus} /> },
    {
      key: 'qtyDelta',
      header: 'Change',
      align: 'right',
      render: (l) => (
        <Text fz="sm" c={Number(l.qtyDelta) < 0 ? 'red' : 'green'}>
          {signed(l.qtyDelta)}
        </Text>
      ),
      accessor: (l) => Number(l.qtyDelta),
    },
    { key: 'note', header: 'Note', accessor: (l) => l.note ?? '' },
  ];
  const canDecide = can('inv.adjustment.approve');
  return (
    <Stack>
      <PageHeader
        title={`Adjustment ${a.adjustmentNo}`}
        description={loc(a.locationId)}
        actions={
          <>
            <StatusBadge status={a.status} />
            {allowed.has('approve') && canDecide && (
              <Button size="xs" loading={approve.isPending} onClick={() => approve.mutate(undefined)}>
                Approve
              </Button>
            )}
            {allowed.has('reject') && canDecide && (
              <Button size="xs" color="red" variant="light" onClick={() => setRejecting(true)}>
                Reject
              </Button>
            )}
            {allowed.has('post') && canDecide && (
              <Button size="xs" loading={post.isPending} onClick={() => post.mutate(undefined)}>
                Post
              </Button>
            )}
            <BackButton to="/inventory/adjustments" />
          </>
        }
      />
      <InfoGrid
        items={[
          ['Requested', formatDateTime(a.createdAt)],
          ['Approved', formatDateTime(a.approvedAt)],
          ['Posted', formatDateTime(a.postedAt)],
          ['Lines', a.lines.length],
        ]}
      />
      {a.approvalRequestId && a.status === 'requested' && (
        <Alert color="yellow">
          Waiting for HO approval.{' '}
          <Link to="/approvals/$id" params={{ id: a.approvalRequestId }}>
            Open the approval request
          </Link>
        </Alert>
      )}
      {a.note && (
        <Text fz="sm" c="dimmed">
          Note: {a.note}
        </Text>
      )}
      <DataGrid
        label="Adjustment lines"
        rows={a.lines}
        columns={columns}
        rowKey={(l) => l.id}
        searchable={false}
      />
      <FormDrawer
        opened={rejecting}
        onClose={() => setRejecting(false)}
        title={`Reject ${a.adjustmentNo}`}
        fields={[{ name: 'comment', label: 'Reason', kind: 'textarea', required: true }]}
        initialValues={{ comment: '' }}
        submitLabel="Reject"
        onSubmit={async (v) => {
          await inv.rejectAdjustment(a.id, String(v.comment));
          notifySuccess(`Adjustment ${a.adjustmentNo} rejected.`);
          await invalidate(['inv'], ['approvals']);
        }}
      />
    </Stack>
  );
}
