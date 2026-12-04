import { Alert, Button, Code, Progress, Stack, Text } from '@mantine/core';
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
import { LocationFilter, StatusFilter, useLocationLabel } from '../inv/shared.js';
import { type PickList, type PickListDetail, type PickTask, type PutawayTask, useWmsApi } from './api.js';

/** Putaway tasks of one warehouse (the API needs a location). */
export function PutawayPage() {
  const wms = useWmsApi();
  const { can } = useAuth();
  const invalidate = useInvalidate();
  const [locationId, setLocationId] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>('open');
  const [confirming, setConfirming] = useState<PutawayTask | null>(null);
  const filter = { locationId: locationId ?? undefined, status: status ?? 'open' };
  const q = useQuery({
    queryKey: ['wms', 'putaway', filter],
    queryFn: () => wms.putawayTasks(filter),
    enabled: !!locationId,
  });
  const columns: Column<PutawayTask>[] = [
    { key: 'taskNo', header: 'Task', render: (t) => <Code>{t.taskNo}</Code>, accessor: (t) => t.taskNo },
    {
      key: 'item',
      header: 'Item',
      accessor: (t) => (t.skuId ? `SKU ${shortId(t.skuId)}` : `Material ${shortId(t.materialId)}`),
    },
    { key: 'fromBinCode', header: 'From bin', accessor: (t) => t.fromBinCode ?? '' },
    { key: 'fromStatus', header: 'From status', render: (t) => <StatusBadge status={t.fromStatus} /> },
    { key: 'suggestedBinCode', header: 'Suggested bin', accessor: (t) => t.suggestedBinCode ?? '' },
    {
      key: 'qty',
      header: 'Qty',
      align: 'right',
      render: (t) => formatNumber(t.qty),
      accessor: (t) => Number(t.qty),
    },
    {
      key: 'qtyOpen',
      header: 'Open',
      align: 'right',
      render: (t) => formatNumber(t.qtyOpen),
      accessor: (t) => Number(t.qtyOpen),
    },
    {
      key: 'createdAt',
      header: 'Created',
      render: (t) => formatDate(t.createdAt),
      accessor: (t) => t.createdAt,
    },
    { key: 'status', header: 'Status', render: (t) => <StatusBadge status={t.status} /> },
  ];
  return (
    <ListPage
      title="Putaway tasks"
      description="Released receipt stock waiting to go from the receiving bin to a storage bin."
      label="Putaway tasks"
      rows={locationId ? q.data : []}
      loading={!!locationId && q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(t) => t.id}
      emptyText={locationId ? 'No tasks.' : 'Pick a warehouse to see its tasks.'}
      rowActions={(t) =>
        t.status === 'open' &&
        can('wms.putaway.execute') && (
          <Button size="compact-xs" variant="light" onClick={() => setConfirming(t)}>
            Confirm
          </Button>
        )
      }
      filters={
        <>
          <LocationFilter value={locationId} onChange={setLocationId} required label="Warehouse" />
          <StatusFilter statuses={['open', 'completed', 'cancelled']} value={status} onChange={setStatus} />
        </>
      }
    >
      <FormDrawer
        opened={confirming !== null}
        onClose={() => setConfirming(null)}
        title={`Confirm putaway ${confirming?.taskNo ?? ''}`}
        fields={[
          ...(confirming?.skuId
            ? [
                {
                  name: 'barcode',
                  label: 'Item barcode',
                  required: true,
                  description: 'Scan the item to confirm it',
                },
              ]
            : []),
          { name: 'toBinCode', label: 'To bin', required: true, uppercase: true },
          { name: 'qty', label: 'Quantity', kind: 'number', min: 0, required: true },
        ]}
        initialValues={{
          barcode: '',
          toBinCode: confirming?.suggestedBinCode ?? '',
          qty: Number(confirming?.qtyOpen ?? 0),
        }}
        submitLabel="Confirm"
        onSubmit={async (v) => {
          const t = confirming!;
          await wms.confirmPutaway(t.id, {
            toBinCode: String(v.toBinCode),
            qty: String(v.qty),
            ...(t.materialId ? { materialId: t.materialId } : { barcode: String(v.barcode) }),
          });
          notifySuccess(`Putaway ${t.taskNo} confirmed.`);
          await invalidate(['wms'], ['inv']);
        }}
      />
    </ListPage>
  );
}

export function PickListsPage() {
  const wms = useWmsApi();
  const navigate = useNavigate();
  const loc = useLocationLabel();
  const [locationId, setLocationId] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const filter = { locationId: locationId ?? undefined, status: status ?? undefined };
  const q = useQuery({ queryKey: ['wms', 'picks', filter], queryFn: () => wms.pickLists(filter) });
  const columns: Column<PickList>[] = [
    {
      key: 'pickListNo',
      header: 'Pick list',
      render: (p) => <Code>{p.pickListNo}</Code>,
      accessor: (p) => p.pickListNo,
    },
    { key: 'purpose', header: 'Purpose', render: (p) => humanize(p.purpose), accessor: (p) => p.purpose },
    { key: 'location', header: 'Location', accessor: (p) => loc(p.locationId) },
    { key: 'taskCount', header: 'Tasks', align: 'right', accessor: (p) => p.taskCount ?? 0 },
    {
      key: 'progress',
      header: 'Picked',
      align: 'right',
      accessor: (p) => `${p.qtyPicked ?? 0} / ${p.qtyToPick ?? 0}`,
    },
    {
      key: 'createdAt',
      header: 'Created',
      render: (p) => formatDate(p.createdAt),
      accessor: (p) => p.createdAt,
    },
    { key: 'status', header: 'Status', render: (p) => <StatusBadge status={p.status} /> },
  ];
  return (
    <ListPage
      title="Pick lists"
      description="Online and transfer picks, walked in bin order."
      label="Pick lists"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(p) => p.id}
      onRowClick={(p) => void navigate({ to: '/warehouse/picks/$id', params: { id: p.id } })}
      filters={
        <>
          <LocationFilter value={locationId} onChange={setLocationId} />
          <StatusFilter
            statuses={['open', 'in_progress', 'completed', 'cancelled']}
            value={status}
            onChange={setStatus}
          />
        </>
      }
    />
  );
}

export function PickListDetailPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const wms = useWmsApi();
  const q = useQuery({ queryKey: ['wms', 'pick', id], queryFn: () => wms.pickList(id) });
  return <QueryState query={q}>{(p) => <PickListView p={p} />}</QueryState>;
}

function PickListView({ p }: { p: PickListDetail }) {
  const wms = useWmsApi();
  const { can } = useAuth();
  const confirm = useConfirm();
  const loc = useLocationLabel();
  const allowed = new Set(p.allowedActions);
  const act = useAction((a: 'complete' | 'cancel') => wms.pickAction(p.id, a), {
    success: (r) => `Pick list ${r.pickListNo} is now ${humanize(r.status).toLowerCase()}.`,
    invalidate: [['wms'], ['inv']],
  });
  const toPick = p.tasks.reduce((s, t) => s + t.qtyToPick, 0);
  const picked = p.tasks.reduce((s, t) => s + t.qtyPicked, 0);
  const columns: Column<PickTask>[] = [
    { key: 'binCode', header: 'Bin', accessor: (t) => t.binCode ?? '' },
    { key: 'skuCode', header: 'SKU', accessor: (t) => t.skuCode ?? shortId(t.skuId) },
    { key: 'qtyToPick', header: 'To pick', align: 'right' },
    { key: 'qtyPicked', header: 'Picked', align: 'right' },
    {
      key: 'pickedAt',
      header: 'Picked at',
      render: (t) => formatDateTime(t.pickedAt),
      accessor: (t) => t.pickedAt,
    },
    { key: 'status', header: 'Status', render: (t) => <StatusBadge status={t.status} /> },
  ];
  const short = p.tasks.filter((t) => t.status === 'open' && t.qtyPicked < t.qtyToPick).length;
  return (
    <Stack>
      <PageHeader
        title={`Pick list ${p.pickListNo}`}
        description={`${loc(p.locationId)} · ${humanize(p.purpose)}`}
        actions={
          <>
            <StatusBadge status={p.status} />
            {allowed.has('complete') && can('wms.pick.manage') && (
              <Button
                size="xs"
                loading={act.isPending}
                onClick={async () => {
                  if (
                    short === 0 ||
                    (await confirm({
                      title: `Complete ${p.pickListNo}?`,
                      message: `${short} task(s) are not fully picked; they are recorded as short.`,
                      confirmLabel: 'Complete',
                    }))
                  )
                    act.mutate('complete');
                }}
              >
                Complete
              </Button>
            )}
            {allowed.has('cancel') && can('wms.pick.manage') && (
              <Button
                size="xs"
                color="red"
                variant="light"
                onClick={async () => {
                  if (
                    await confirm({
                      title: `Cancel ${p.pickListNo}?`,
                      message:
                        'The pick list is cancelled; its reservations stay with the order or transfer.',
                      danger: true,
                      confirmLabel: 'Cancel pick list',
                    })
                  )
                    act.mutate('cancel');
                }}
              >
                Cancel
              </Button>
            )}
            <BackButton to="/warehouse/picks" />
          </>
        }
      />
      <InfoGrid
        items={[
          ['Tasks', p.tasks.length],
          ['Units picked', `${picked} / ${toPick}`],
          ['Started', formatDateTime(p.startedAt)],
          ['Completed', formatDateTime(p.completedAt)],
        ]}
      />
      <Progress value={toPick ? (picked / toPick) * 100 : 0} aria-label="Pick progress" />
      {p.status === 'open' || p.status === 'in_progress' ? (
        <Alert color="blue">
          Pickers confirm each task by scanning the bin and the item on the handheld.
        </Alert>
      ) : null}
      <DataGrid label="Pick tasks" rows={p.tasks} columns={columns} rowKey={(t) => t.id} searchable={false} />
      {p.sourceType && (
        <Text fz="sm" c="dimmed">
          Source: {humanize(p.sourceType)} {shortId(p.sourceId)}
        </Text>
      )}
    </Stack>
  );
}
