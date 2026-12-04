import { Alert, Button, Code, Group, Stack, Tabs, Text } from '@mantine/core';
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
  formatNumber,
  humanize,
  InfoGrid,
  notifySuccess,
  PageHeader,
  QueryState,
  Section,
  shortId,
  StatusBadge,
} from '../../components/index.js';
import { useInvalidate } from '../org/hooks.js';
import { LocationFilter, StatusFilter, useLocationLabel } from '../inv/shared.js';
import {
  type Discrepancy,
  RECEIPT_STATUSES,
  type Receipt,
  type ReceiptDetail,
  type ReceiptLine,
  useWmsApi,
} from './api.js';

/** CTL exception resolution codes the API accepts for receipt discrepancies. */
const RESOLUTION_CODES = ['FIXED', 'ACCEPTED', 'SUPPLIER', 'WRITTEN_OFF', 'DUPLICATE'];

function ReceiptsTab() {
  const wms = useWmsApi();
  const navigate = useNavigate();
  const loc = useLocationLabel();
  const [status, setStatus] = useState<string | null>(null);
  const [locationId, setLocationId] = useState<string | null>(null);
  const filter = { status: status ?? undefined, locationId: locationId ?? undefined };
  const q = useQuery({ queryKey: ['wms', 'receipts', filter], queryFn: () => wms.receipts(filter) });
  const columns: Column<Receipt>[] = [
    {
      key: 'receiptNo',
      header: 'Receipt',
      render: (r) => <Code>{r.receiptNo}</Code>,
      accessor: (r) => r.receiptNo,
    },
    { key: 'location', header: 'Location', accessor: (r) => loc(r.locationId) },
    {
      key: 'sourceType',
      header: 'Source',
      accessor: (r) => `${humanize(r.sourceType)} ${r.sourceRef ?? ''}`,
    },
    { key: 'lineCount', header: 'Lines', align: 'right', accessor: (r) => r.lineCount ?? 0 },
    {
      key: 'openDiscrepancies',
      header: 'Open discrepancies',
      align: 'right',
      render: (r) => (
        <Text fz="sm" c={(r.openDiscrepancies ?? 0) > 0 ? 'red' : undefined}>
          {r.openDiscrepancies ?? 0}
        </Text>
      ),
      accessor: (r) => r.openDiscrepancies ?? 0,
    },
    {
      key: 'createdAt',
      header: 'Created',
      render: (r) => formatDate(r.createdAt),
      accessor: (r) => r.createdAt,
    },
    {
      key: 'inspectionStatus',
      header: 'Receipt check',
      render: (r) => <StatusBadge status={r.inspectionStatus} />,
    },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];
  return (
    <Stack gap="xs">
      <Group gap="sm" align="flex-end">
        <StatusFilter statuses={RECEIPT_STATUSES} value={status} onChange={setStatus} />
        <LocationFilter value={locationId} onChange={setLocationId} />
      </Group>
      <DataGrid
        label="Receipts"
        rows={q.data}
        loading={q.isPending}
        error={q.error}
        columns={columns}
        rowKey={(r) => r.id}
        onRowClick={(r) => void navigate({ to: '/warehouse/receipts/$id', params: { id: r.id } })}
      />
    </Stack>
  );
}

/** Discrepancy grid with the resolve action (wms.discrepancy.resolve, open discrepancies only). */
function DiscrepancyGrid({
  rows,
  loading,
  error,
}: {
  rows: Discrepancy[] | undefined;
  loading?: boolean;
  error?: unknown;
}) {
  const wms = useWmsApi();
  const { can } = useAuth();
  const invalidate = useInvalidate();
  const navigate = useNavigate();
  const [resolving, setResolving] = useState<Discrepancy | null>(null);
  const columns: Column<Discrepancy>[] = [
    {
      key: 'discrepancyNo',
      header: 'Discrepancy',
      render: (d) => <Code>{d.discrepancyNo}</Code>,
      accessor: (d) => d.discrepancyNo,
    },
    ...(rows?.some((d) => d.receiptNo)
      ? [{ key: 'receiptNo', header: 'Receipt', accessor: (d: Discrepancy) => d.receiptNo ?? '' }]
      : []),
    {
      key: 'discrepancyType',
      header: 'Type',
      render: (d) => humanize(d.discrepancyType),
      accessor: (d) => d.discrepancyType,
    },
    {
      key: 'qty',
      header: 'Qty',
      align: 'right',
      render: (d) => formatNumber(d.qty),
      accessor: (d) => Number(d.qty),
    },
    {
      key: 'resolution',
      header: 'Resolution',
      accessor: (d) => (d.resolutionReasonCode ? `${d.resolutionReasonCode}: ${d.resolutionNote ?? ''}` : ''),
    },
    { key: 'status', header: 'Status', render: (d) => <StatusBadge status={d.status} /> },
  ];
  return (
    <>
      <DataGrid
        label="Discrepancies"
        rows={rows}
        loading={loading}
        error={error}
        columns={columns}
        rowKey={(d) => d.id}
        searchable={false}
        emptyText="No discrepancies."
        onRowClick={
          rows?.some((d) => d.receiptNo)
            ? (d) => void navigate({ to: '/warehouse/receipts/$id', params: { id: d.receiptId } })
            : undefined
        }
        rowActions={(d) =>
          d.status === 'open' &&
          can('wms.discrepancy.resolve') && (
            <Button size="compact-xs" variant="light" onClick={() => setResolving(d)}>
              Resolve
            </Button>
          )
        }
      />
      <FormDrawer
        opened={resolving !== null}
        onClose={() => setResolving(null)}
        title={`Resolve ${resolving?.discrepancyNo ?? ''}`}
        fields={[
          {
            name: 'reasonCode',
            label: 'Resolution',
            kind: 'select',
            required: true,
            options: RESOLUTION_CODES.map((c) => ({ value: c, label: humanize(c) })),
          },
          { name: 'note', label: 'Note', kind: 'textarea', required: true },
        ]}
        initialValues={{ reasonCode: '', note: '' }}
        submitLabel="Resolve"
        onSubmit={async (v) => {
          await wms.resolveDiscrepancy(resolving!.id, {
            reasonCode: String(v.reasonCode),
            note: String(v.note),
          });
          notifySuccess(`${resolving!.discrepancyNo} resolved.`);
          await invalidate(['wms']);
        }}
      />
    </>
  );
}

function DiscrepanciesTab() {
  const wms = useWmsApi();
  const [status, setStatus] = useState<string | null>('open');
  const filter = { status: status ?? undefined };
  const q = useQuery({
    queryKey: ['wms', 'discrepancies', filter],
    queryFn: () => wms.discrepancies(filter),
  });
  return (
    <Stack gap="xs">
      <Group>
        <StatusFilter statuses={['open', 'resolved']} value={status} onChange={setStatus} />
      </Group>
      <DiscrepancyGrid rows={q.data} loading={q.isPending} error={q.error} />
    </Stack>
  );
}

/** Inbound receipts and receiving discrepancies (spec §5.12, AC-23). */
export function ReceiptsPage() {
  return (
    <Stack gap="xs">
      <PageHeader title="Receipts" description="Inbound receipts by scan, receipt check and discrepancies." />
      <Tabs defaultValue="receipts" keepMounted={false}>
        <Tabs.List>
          <Tabs.Tab value="receipts">Receipts</Tabs.Tab>
          <Tabs.Tab value="discrepancies">Discrepancies</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="receipts" pt="xs">
          <ReceiptsTab />
        </Tabs.Panel>
        <Tabs.Panel value="discrepancies" pt="xs">
          <DiscrepanciesTab />
        </Tabs.Panel>
      </Tabs>
    </Stack>
  );
}

export function ReceiptDetailPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const wms = useWmsApi();
  const q = useQuery({ queryKey: ['wms', 'receipt', id], queryFn: () => wms.receipt(id) });
  return <QueryState query={q}>{(r) => <ReceiptView r={r} />}</QueryState>;
}

function ReceiptView({ r }: { r: ReceiptDetail }) {
  const wms = useWmsApi();
  const { can } = useAuth();
  const loc = useLocationLabel();
  const invalidate = useInvalidate();
  const [completing, setCompleting] = useState(false);
  const [releasing, setReleasing] = useState(false);
  const allowed = new Set(r.allowedActions);
  const canComplete =
    (allowed.has('complete') || allowed.has('complete_with_variance')) && can('wms.receipt.complete');
  const canRelease =
    (r.status === 'completed' || r.status === 'completed_with_variance') &&
    r.inspectionStatus === 'pending' &&
    can('wms.receipt.release');
  const good = (l: ReceiptLine) => Number(l.qtyReceived) - Number(l.qtyDamaged);
  const columns: Column<ReceiptLine>[] = [
    { key: 'lineNo', header: '#', align: 'right' },
    {
      key: 'item',
      header: 'Item',
      accessor: (l) => l.skuCode ?? (l.skuId ? shortId(l.skuId) : `Material ${shortId(l.materialId)}`),
    },
    {
      key: 'qtyExpected',
      header: 'Expected',
      align: 'right',
      render: (l) => formatNumber(l.qtyExpected),
      accessor: (l) => Number(l.qtyExpected),
    },
    {
      key: 'qtyReceived',
      header: 'Received',
      align: 'right',
      render: (l) => formatNumber(l.qtyReceived),
      accessor: (l) => Number(l.qtyReceived),
    },
    {
      key: 'qtyDamaged',
      header: 'Damaged',
      align: 'right',
      render: (l) => formatNumber(l.qtyDamaged),
      accessor: (l) => Number(l.qtyDamaged),
    },
    {
      key: 'qtyShort',
      header: 'Short',
      align: 'right',
      render: (l) => (
        <Text fz="sm" c={Number(l.qtyShort) > 0 ? 'red' : undefined}>
          {formatNumber(l.qtyShort)}
        </Text>
      ),
      accessor: (l) => Number(l.qtyShort),
    },
    {
      key: 'qtyExcess',
      header: 'Excess',
      align: 'right',
      render: (l) => formatNumber(l.qtyExcess),
      accessor: (l) => Number(l.qtyExcess),
    },
    {
      key: 'qtyReleased',
      header: 'Released',
      align: 'right',
      render: (l) => formatNumber(l.qtyReleased),
      accessor: (l) => Number(l.qtyReleased),
    },
    {
      key: 'qtyRejected',
      header: 'Rejected',
      align: 'right',
      render: (l) => formatNumber(l.qtyRejected),
      accessor: (l) => Number(l.qtyRejected),
    },
  ];
  return (
    <Stack>
      <PageHeader
        title={`Receipt ${r.receiptNo}`}
        description={`${loc(r.locationId)} · ${humanize(r.sourceType)} ${r.sourceRef ?? ''}`}
        actions={
          <>
            <StatusBadge status={r.status} />
            {canComplete && (
              <Button size="xs" onClick={() => setCompleting(true)}>
                Complete receipt
              </Button>
            )}
            {canRelease && (
              <Button size="xs" onClick={() => setReleasing(true)}>
                Record receipt check
              </Button>
            )}
            <BackButton to="/warehouse/receipts" />
          </>
        }
      />
      <InfoGrid
        cols={5}
        items={[
          ['Expected cartons', r.expectedCartons ?? '–'],
          ['Scanned cartons', formatNumber(r.scannedCartons)],
          ['Scanned units', formatNumber(r.scannedUnits)],
          ['Completed', formatDateTime(r.completedAt)],
          ['Receipt check', <StatusBadge key="i" status={r.inspectionStatus} />],
        ]}
      />
      {r.status === 'open' || r.status === 'receiving' ? (
        <Alert color="blue">Units are scanned on the warehouse handheld; this page shows progress.</Alert>
      ) : null}
      <DataGrid
        label="Receipt lines"
        rows={r.lines}
        columns={columns}
        rowKey={(l) => l.id}
        searchable={false}
      />
      <Section title="Discrepancies">
        <DiscrepancyGrid rows={r.discrepancies} />
      </Section>
      {r.note && (
        <Text fz="sm" c="dimmed">
          Note: {r.note}
        </Text>
      )}
      <FormDrawer
        opened={completing}
        onClose={() => setCompleting(false)}
        title={`Complete ${r.receiptNo}`}
        intro={
          <Text fz="sm">
            Shortages, damage and excess against the expected quantities are raised as discrepancies.
          </Text>
        }
        fields={[{ name: 'note', label: 'Note', kind: 'textarea' }]}
        initialValues={{ note: '' }}
        submitLabel="Complete"
        onSubmit={async (v) => {
          const res = await wms.completeReceipt(r.id, v.note ? String(v.note) : undefined);
          notifySuccess(`Receipt ${res.receiptNo} is now ${humanize(res.status).toLowerCase()}.`);
          await invalidate(['wms']);
        }}
      />
      <FormDrawer
        opened={releasing}
        onClose={() => setReleasing(false)}
        title={`Receipt check for ${r.receiptNo}`}
        intro={
          <Text fz="sm">
            Enter units that fail the check per line (they go to damaged). Everything else is released for
            putaway.
          </Text>
        }
        fields={r.lines.map((l) => ({
          name: l.id,
          label: `Line ${l.lineNo} · ${l.skuCode ?? shortId(l.skuId ?? l.materialId)} (good ${good(l)})`,
          kind: 'number' as const,
          min: 0,
          max: good(l),
        }))}
        initialValues={Object.fromEntries(r.lines.map((l) => [l.id, 0]))}
        submitLabel="Release"
        onSubmit={async (v) => {
          const lines = r.lines
            .filter((l) => Number(v[l.id] ?? 0) > 0)
            .map((l) => ({ lineId: l.id, qtyRejected: String(v[l.id]) }));
          await wms.releaseReceipt(r.id, lines);
          notifySuccess(`Receipt ${r.receiptNo} released for putaway.`);
          await invalidate(['wms']);
        }}
      />
    </Stack>
  );
}
