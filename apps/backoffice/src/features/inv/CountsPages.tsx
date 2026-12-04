import { Alert, Button, Checkbox, Code, Stack, Text } from '@mantine/core';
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
  formatMoney,
  formatNumber,
  humanize,
  InfoGrid,
  isoToday,
  ListPage,
  notifySuccess,
  PageHeader,
  QueryState,
  Section,
  shortId,
  StatusBadge,
  useAction,
  useConfirm,
} from '../../components/index.js';
import { useInvalidate, useLocationOptions } from '../org/hooks.js';
import { COUNT_STATUSES, type CountLine, type CountPlan, type CountPlanDetail, useInvApi } from './api.js';
import { LocationFilter, signed, StatusFilter, useLocationLabel } from './shared.js';

export function CountsPage() {
  const inv = useInvApi();
  const navigate = useNavigate();
  const { can } = useAuth();
  const loc = useLocationLabel();
  const locations = useLocationOptions();
  const invalidate = useInvalidate();
  const [status, setStatus] = useState<string | null>(null);
  const [locationId, setLocationId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const filter = { status: status ?? undefined, locationId: locationId ?? undefined };
  const q = useQuery({ queryKey: ['inv', 'counts', filter], queryFn: () => inv.countPlans(filter) });
  const columns: Column<CountPlan>[] = [
    { key: 'countNo', header: 'Count', render: (r) => <Code>{r.countNo}</Code>, accessor: (r) => r.countNo },
    { key: 'countType', header: 'Type', render: (r) => humanize(r.countType), accessor: (r) => r.countType },
    { key: 'location', header: 'Location', accessor: (r) => loc(r.locationId) },
    {
      key: 'scheduledOn',
      header: 'Scheduled',
      render: (r) => formatDate(r.scheduledOn),
      accessor: (r) => r.scheduledOn,
    },
    {
      key: 'countedAt',
      header: 'Counted',
      render: (r) => formatDateTime(r.countedAt),
      accessor: (r) => r.countedAt,
    },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];
  return (
    <ListPage
      title="Stock counts"
      description="Count plans, blind counts and HO variance review (spec §6.12)."
      label="Count plans"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={(r) => void navigate({ to: '/inventory/counts/$id', params: { id: r.id } })}
      actions={
        can('inv.count.plan') && (
          <Button size="xs" onClick={() => setCreating(true)}>
            New count plan
          </Button>
        )
      }
      filters={
        <>
          <StatusFilter statuses={COUNT_STATUSES} value={status} onChange={setStatus} />
          <LocationFilter value={locationId} onChange={setLocationId} />
        </>
      }
    >
      <FormDrawer
        opened={creating}
        onClose={() => setCreating(false)}
        title="New count plan"
        intro={
          <Text fz="sm" c="dimmed">
            Section and bin-cycle counts are planned from the handheld by bin; here you plan full or ad-hoc
            counts of a whole location.
          </Text>
        }
        fields={[
          {
            name: 'locationId',
            label: 'Location',
            kind: 'select',
            options: locations.options,
            required: true,
            searchable: true,
          },
          {
            name: 'countType',
            label: 'Count type',
            kind: 'select',
            required: true,
            options: [
              { value: 'full_quarterly', label: 'Full (quarterly)' },
              { value: 'adhoc', label: 'Ad hoc' },
            ],
          },
          { name: 'scheduledOn', label: 'Scheduled on', kind: 'date', required: true },
        ]}
        initialValues={{ locationId: '', countType: 'full_quarterly', scheduledOn: isoToday() }}
        submitLabel="Create"
        onSubmit={async (v) => {
          const r = await inv.createCountPlan({ ...v, scope: {} });
          notifySuccess(`Count ${r.countNo} planned.`);
          await invalidate(['inv', 'counts']);
        }}
      />
    </ListPage>
  );
}

export function CountDetailPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const inv = useInvApi();
  const q = useQuery({ queryKey: ['inv', 'count', id], queryFn: () => inv.countPlan(id) });
  return <QueryState query={q}>{(p) => <CountView p={p} />}</QueryState>;
}

function CountView({ p }: { p: CountPlanDetail }) {
  const inv = useInvApi();
  const { can } = useAuth();
  const confirm = useConfirm();
  const refresh = useInvalidate();
  const loc = useLocationLabel();
  const [selected, setSelected] = useState<string[]>([]);
  const [reviewing, setReviewing] = useState(false);
  const linesQ = useQuery({ queryKey: ['inv', 'count', p.id, 'lines'], queryFn: () => inv.countLines(p.id) });
  const allowed = new Set(p.allowedActions);
  const invalidate = [['inv']];

  const act = useAction((a: 'start' | 'post' | 'cancel') => inv.countAction(p.id, a), {
    success: (r) =>
      r.status === 'posted'
        ? `Count ${r.countNo} posted.`
        : r.approvalRequestId && r.status === 'reviewed'
          ? `Count ${r.countNo} variances sent for approval.`
          : `Count ${r.countNo} is now ${humanize(r.status).toLowerCase()}.`,
    invalidate,
  });
  const submit = useAction(() => inv.submitCounts(p.id), {
    success: (r) => `Count ${r.countNo} submitted for review.`,
    invalidate,
  });
  const recount = useAction((ids: string[]) => inv.requestRecount(p.id, ids), {
    success: (r) => `Recount requested on ${r.countNo}.`,
    invalidate,
  });

  const lines = linesQ.data ?? [];
  // Reviewers get snapshot, movements and variance; counters get blind lines without them.
  const reviewerView = lines.some((l) => l.snapshotQty !== undefined);
  const canSelect = allowed.has('recount') && can('inv.count.review') && reviewerView;
  const columns: Column<CountLine>[] = [
    ...(canSelect
      ? [
          {
            key: 'select',
            header: '',
            sortable: false,
            render: (l: CountLine) => (
              <Checkbox
                size="xs"
                aria-label={`Select ${l.binCode} ${shortId(l.skuId)} for recount`}
                checked={selected.includes(l.id)}
                onChange={(e) =>
                  setSelected((s) => (e.currentTarget.checked ? [...s, l.id] : s.filter((x) => x !== l.id)))
                }
              />
            ),
          } satisfies Column<CountLine>,
        ]
      : []),
    { key: 'binCode', header: 'Bin' },
    { key: 'sku', header: 'SKU', accessor: (l) => shortId(l.skuId) },
    ...(reviewerView
      ? ([
          { key: 'snapshotQty', header: 'Snapshot', align: 'right', accessor: (l) => l.snapshotQty ?? 0 },
          {
            key: 'movementsSinceSnapshot',
            header: 'Moved since',
            align: 'right',
            render: (l) => signed(l.movementsSinceSnapshot ?? 0),
            accessor: (l) => l.movementsSinceSnapshot ?? 0,
          },
          {
            key: 'expected',
            header: 'System qty',
            align: 'right',
            accessor: (l) => (l.snapshotQty ?? 0) + (l.movementsSinceSnapshot ?? 0),
          },
        ] satisfies Column<CountLine>[])
      : []),
    {
      key: 'countedQty',
      header: 'Counted',
      align: 'right',
      accessor: (l) => l.countedQty ?? '',
      render: (l) =>
        l.countedQty === null ? (
          <Text c="dimmed" fz="sm">
            Not counted
          </Text>
        ) : (
          l.countedQty
        ),
    },
    ...(reviewerView
      ? ([
          {
            key: 'variance',
            header: 'Variance',
            align: 'right',
            render: (l) =>
              l.variance === null || l.variance === undefined ? (
                ''
              ) : (
                <Text
                  fz="sm"
                  fw={l.variance !== 0 ? 600 : undefined}
                  c={l.variance !== 0 ? 'red' : undefined}
                >
                  {signed(l.variance)}
                </Text>
              ),
            accessor: (l) => l.variance ?? 0,
          },
          {
            key: 'value',
            header: 'Variance value',
            align: 'right',
            render: (l) => (l.variance ? formatMoney((l.variance ?? 0) * Number(l.unitCost ?? 0)) : ''),
            accessor: (l) => (l.variance ?? 0) * Number(l.unitCost ?? 0),
          },
        ] satisfies Column<CountLine>[])
      : []),
    { key: 'recountRequested', header: 'Recount', accessor: (l) => (l.recountRequested ? 'Requested' : '') },
  ];

  return (
    <Stack>
      <PageHeader
        title={`Count ${p.countNo}`}
        description={`${loc(p.locationId)} · ${humanize(p.countType)} · scheduled ${formatDate(p.scheduledOn)}`}
        actions={
          <>
            <StatusBadge status={p.status} />
            {allowed.has('start') && can('inv.count.plan') && (
              <Button size="xs" loading={act.isPending} onClick={() => act.mutate('start')}>
                Start count
              </Button>
            )}
            {allowed.has('submit') && can('inv.count.enter') && (
              <Button size="xs" loading={submit.isPending} onClick={() => submit.mutate(undefined)}>
                Submit counts
              </Button>
            )}
            {allowed.has('review') && can('inv.count.review') && (
              <Button size="xs" onClick={() => setReviewing(true)}>
                Mark reviewed
              </Button>
            )}
            {allowed.has('post') && can('inv.count.post') && !p.approvalRequestId && (
              <Button
                size="xs"
                loading={act.isPending}
                onClick={async () => {
                  if (
                    await confirm({
                      title: `Post ${p.countNo}?`,
                      message:
                        p.summary.withVariance > 0
                          ? `${p.summary.withVariance} line(s) with variances (net ${signed(p.summary.netVariance)}) go to HO approval; the stock ledger is adjusted once approved.`
                          : 'No variances: the count is posted at once.',
                      confirmLabel: 'Post variances',
                    })
                  )
                    act.mutate('post');
                }}
              >
                Post variances
              </Button>
            )}
            {allowed.has('cancel') && can('inv.count.plan') && (
              <Button
                size="xs"
                color="red"
                variant="light"
                onClick={async () => {
                  if (
                    await confirm({
                      title: `Cancel ${p.countNo}?`,
                      message: 'Counts entered so far are discarded.',
                      danger: true,
                      confirmLabel: 'Cancel count',
                    })
                  )
                    act.mutate('cancel');
                }}
              >
                Cancel count
              </Button>
            )}
            <BackButton to="/inventory/counts" />
          </>
        }
      />
      <InfoGrid
        cols={5}
        items={[
          ['Lines', formatNumber(p.summary.lines)],
          ['Counted', formatNumber(p.summary.counted)],
          ['Lines with variance', formatNumber(p.summary.withVariance)],
          ['Net variance (units)', signed(p.summary.netVariance)],
          ['Variance value', formatMoney(p.summary.varianceValue)],
        ]}
      />
      {p.approvalRequestId && p.status === 'reviewed' && (
        <Alert color="yellow">
          Variance posting is waiting for approval.{' '}
          <Link to="/approvals/$id" params={{ id: p.approvalRequestId }}>
            Open the approval request
          </Link>
        </Alert>
      )}
      {p.reviewNote && (
        <Text fz="sm" c="dimmed">
          Review note: {p.reviewNote}
        </Text>
      )}
      <Section
        title="Count lines"
        actions={
          canSelect && (
            <Button
              size="xs"
              variant="light"
              disabled={!selected.length}
              loading={recount.isPending}
              onClick={() => recount.mutate(selected, { onSuccess: () => setSelected([]) })}
            >
              Request recount ({selected.length})
            </Button>
          )
        }
      >
        <DataGrid
          label="Count lines"
          rows={linesQ.data}
          loading={linesQ.isPending}
          error={linesQ.error}
          columns={columns}
          rowKey={(l) => l.id}
          initialSort={reviewerView ? undefined : { key: 'binCode', dir: 'asc' }}
        />
      </Section>
      <FormDrawer
        opened={reviewing}
        onClose={() => setReviewing(false)}
        title={`Review ${p.countNo}`}
        intro={
          <Text fz="sm">
            Differences at or above the configured value raise a stock-difference exception in the control
            tower.
          </Text>
        }
        fields={[{ name: 'note', label: 'Review note', kind: 'textarea' }]}
        initialValues={{ note: '' }}
        submitLabel="Mark reviewed"
        onSubmit={async (v) => {
          const r = await inv.reviewCount(p.id, v.note ? String(v.note) : undefined);
          notifySuccess(`Count ${r.countNo} reviewed.`);
          await refresh(['inv']);
        }}
      />
    </Stack>
  );
}
