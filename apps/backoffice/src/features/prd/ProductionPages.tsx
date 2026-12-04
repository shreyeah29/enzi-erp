import { Badge, Button, Code, Group, Select, Stack, Switch, Table, Text, Tooltip } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { useAuth } from '../../auth/AuthProvider.js';
import {
  BackButton,
  type Column,
  DataGrid,
  formatDate,
  formatMoney,
  formatNumber,
  FormDrawer,
  humanize,
  InfoGrid,
  isoToday,
  ListPage,
  notifyError,
  notifySuccess,
  PageHeader,
  QueryState,
  Section,
  StatusBadge,
  useConfirm,
} from '../../components/index.js';
import { useInvalidate } from '../org/hooks.js';
import {
  type BoardMilestone,
  type Delay,
  type MilestoneStatus,
  type ProductionDetail,
  type ProductionOrder,
  type ProgressUpdate,
  usePrdApi,
} from './api.js';

const MS_COLOR: Record<MilestoneStatus, string> = {
  pending: 'gray',
  in_progress: 'blue',
  done: 'green',
  late: 'red',
};

function MilestoneChips({ milestones }: { milestones: BoardMilestone[] | null | undefined }) {
  if (!milestones?.length) return <Text fz="xs">–</Text>;
  return (
    <Group gap={2} wrap="nowrap">
      {milestones.map((m) => (
        <Tooltip
          key={m.code}
          label={`${m.name}: ${humanize(m.status)}${m.actualDate ? ` ${formatDate(m.actualDate)}` : m.plannedDate ? `, planned ${formatDate(m.plannedDate)}` : ''}`}
        >
          <Badge size="xs" radius="sm" variant="light" color={MS_COLOR[m.status]}>
            {m.code}
          </Badge>
        </Tooltip>
      ))}
    </Group>
  );
}

/** Production status board (spec §4.6, UI-09): every open PO with its milestones and lateness. */
export function ProductionBoardPage() {
  const api = usePrdApi();
  const navigate = useNavigate();
  const [status, setStatus] = useState<string | null>('planned,in_production');
  const [late, setLate] = useState(false);
  const filter = { status: status ?? undefined, late: late || undefined };
  const q = useQuery({ queryKey: ['prd', 'board', filter], queryFn: () => api.board(filter) });

  const columns: Column<ProductionOrder>[] = [
    { key: 'poNo', header: 'PO', render: (r) => <Code>{r.poNo}</Code>, accessor: (r) => r.poNo },
    { key: 'supplierName', header: 'Supplier' },
    { key: 'poType', header: 'Type', render: (r) => humanize(r.poType), accessor: (r) => r.poType },
    {
      key: 'exFactoryDate',
      header: 'Ex-factory',
      render: (r) => formatDate(r.exFactoryDate),
      accessor: (r) => r.exFactoryDate,
    },
    {
      key: 'forecastExFactoryDate',
      header: 'Forecast',
      render: (r) => formatDate(r.forecastExFactoryDate),
      accessor: (r) => r.forecastExFactoryDate,
    },
    {
      key: 'milestones',
      header: 'Milestones',
      sortable: false,
      render: (r) => <MilestoneChips milestones={r.milestones} />,
      accessor: (r) => (r.milestones ?? []).map((m) => m.code).join(' '),
    },
    {
      key: 'daysLate',
      header: 'Days late',
      align: 'right',
      render: (r) =>
        r.daysLate ? (
          <Text c="red" fz="sm" fw={600}>
            {r.daysLate}
          </Text>
        ) : (
          ''
        ),
      accessor: (r) => r.daysLate ?? 0,
    },
    {
      key: 'lastUpdateOn',
      header: 'Last update',
      render: (r) => formatDate(r.lastUpdateOn),
      accessor: (r) => r.lastUpdateOn,
    },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];

  return (
    <ListPage
      title="Production status board"
      description="Open purchase orders in production, their milestones and ex-factory risk."
      label="Production orders"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={(r) => void navigate({ to: '/production/orders/$poId', params: { poId: r.poId } })}
      filters={
        <>
          <Select
            size="xs"
            label="Status"
            placeholder="Any (not cancelled)"
            clearable
            data={[
              { value: 'planned,in_production', label: 'Open' },
              { value: 'planned', label: 'Planned' },
              { value: 'in_production', label: 'In production' },
              { value: 'ex_factory', label: 'Ex-factory' },
              { value: 'cancelled', label: 'Cancelled' },
            ]}
            value={status}
            onChange={setStatus}
          />
          <Switch
            size="xs"
            label="Late only"
            checked={late}
            onChange={(e) => setLate(e.currentTarget.checked)}
          />
        </>
      }
    />
  );
}

export function ProductionOrderPage() {
  const { poId } = useParams({ strict: false }) as { poId: string };
  const api = usePrdApi();
  const q = useQuery({ queryKey: ['prd', 'order', poId], queryFn: () => api.order(poId) });
  return <QueryState query={q}>{(o) => <OrderView o={o} />}</QueryState>;
}

function OrderView({ o }: { o: ProductionDetail }) {
  const api = usePrdApi();
  const { can } = useAuth();
  const invalidate = useInvalidate();
  const [progress, setProgress] = useState(false);
  const open = o.status === 'planned' || o.status === 'in_production';

  return (
    <Stack>
      <PageHeader
        title={`Production ${o.poNo}`}
        description={`${o.supplierCode} · ${o.supplierName} · ${humanize(o.poType)}`}
        actions={
          <>
            <StatusBadge status={o.status} />
            {open && can('prd.progress.update') && (
              <Button size="xs" onClick={() => setProgress(true)}>
                Record progress
              </Button>
            )}
            <Button size="xs" variant="subtle" component={Link} to={`/sourcing/purchase-orders/${o.poId}`}>
              Open PO
            </Button>
            <BackButton to="/production/board" />
          </>
        }
      />
      <InfoGrid
        items={[
          ['Ex-factory', formatDate(o.exFactoryDate)],
          ['Late after', formatDate(o.lateAfter)],
          ['Forecast ex-factory', formatDate(o.forecastExFactoryDate)],
          ['Actual ex-factory', formatDate(o.actualExFactoryDate)],
        ]}
      />
      {o.openDelay && (
        <Section title="Open delay">
          <Text fz="sm">
            {o.openDelay.daysLate} day(s) late · penalty{' '}
            {o.openDelay.penaltyAmount
              ? formatMoney(o.openDelay.penaltyAmount, o.openDelay.penaltyCurrency ?? o.currency)
              : 'n/a'}{' '}
            ({humanize(o.openDelay.penaltyStatus)}). <Link to="/production/delays">Go to delays</Link>
          </Text>
        </Section>
      )}
      <Section title="Milestones">
        <Table fz="sm" aria-label="Milestones" withTableBorder>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>#</Table.Th>
              <Table.Th>Milestone</Table.Th>
              <Table.Th>Planned</Table.Th>
              <Table.Th>Forecast</Table.Th>
              <Table.Th>Actual</Table.Th>
              <Table.Th style={{ textAlign: 'right' }}>Qty done</Table.Th>
              <Table.Th>Status</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {o.milestones.map((m) => (
              <Table.Tr key={m.id}>
                <Table.Td>{m.seq}</Table.Td>
                <Table.Td>
                  {m.name} <Code>{m.code}</Code>
                </Table.Td>
                <Table.Td>{formatDate(m.plannedDate)}</Table.Td>
                <Table.Td>{formatDate(m.forecastDate)}</Table.Td>
                <Table.Td>{formatDate(m.actualDate)}</Table.Td>
                <Table.Td style={{ textAlign: 'right' }}>{formatNumber(m.qtyCompleted)}</Table.Td>
                <Table.Td>
                  <Badge size="sm" radius="sm" variant="light" color={MS_COLOR[m.status]}>
                    {humanize(m.status)}
                  </Badge>
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </Section>
      <Section title="Progress updates">
        <DataGrid<ProgressUpdate>
          label="Progress updates"
          rows={o.progressUpdates}
          rowKey={(p) => p.id}
          searchable={false}
          emptyText="No progress reported yet."
          columns={[
            { key: 'reportDate', header: 'Report date', render: (p) => formatDate(p.reportDate) },
            { key: 'milestoneName', header: 'Milestone' },
            { key: 'qtyCompleted', header: 'Qty', align: 'right' },
            { key: 'remarks', header: 'Remarks', accessor: (p) => p.remarks ?? '' },
            { key: 'enteredByName', header: 'By', accessor: (p) => p.enteredByName ?? '' },
          ]}
        />
      </Section>
      <FormDrawer
        opened={progress}
        onClose={() => setProgress(false)}
        title={`Progress on ${o.poNo}`}
        fields={[
          {
            name: 'milestoneTemplateId',
            label: 'Milestone',
            kind: 'select',
            required: true,
            options: o.milestones.map((m) => ({
              value: m.milestoneTemplateId,
              label: `${m.seq}. ${m.name}`,
            })),
          },
          { name: 'reportDate', label: 'Report date', kind: 'date', required: true },
          { name: 'qtyCompleted', label: 'Quantity completed (cumulative)', kind: 'number', min: 0 },
          { name: 'milestoneDone', label: 'Milestone finished', kind: 'checkbox' },
          {
            name: 'actualDate',
            label: 'Finished on',
            kind: 'date',
            hidden: (v) => !v.milestoneDone,
          },
          {
            name: 'forecastDate',
            label: 'Milestone forecast',
            kind: 'date',
            hidden: (v) => !!v.milestoneDone,
          },
          { name: 'forecastExFactoryDate', label: 'Forecast ex-factory', kind: 'date' },
          { name: 'remarks', label: 'Remarks', kind: 'textarea' },
        ]}
        initialValues={{
          milestoneTemplateId: '',
          reportDate: isoToday(),
          qtyCompleted: 0,
          milestoneDone: false,
          actualDate: '',
          forecastDate: '',
          forecastExFactoryDate: '',
          remarks: '',
        }}
        submitLabel="Save progress"
        onSubmit={async (v) => {
          await api.addProgress(o.poId, v);
          notifySuccess('Progress recorded.');
          await invalidate(['prd']);
        }}
      />
    </Stack>
  );
}

type DelayAct = 'reason' | 'waive' | null;

/** Late orders with penalty decisions (spec §4.6 (c)): reason code, confirm or waive the penalty, close. */
export function DelaysPage() {
  const api = usePrdApi();
  const { can } = useAuth();
  const confirm = useConfirm();
  const invalidate = useInvalidate();
  const [status, setStatus] = useState<string | null>('open');
  const [penaltyStatus, setPenaltyStatus] = useState<string | null>(null);
  const [target, setTarget] = useState<{ d: Delay; act: DelayAct } | null>(null);
  const filter = { status: status ?? undefined, penaltyStatus: penaltyStatus ?? undefined };
  const q = useQuery({ queryKey: ['prd', 'delays', filter], queryFn: () => api.delays(filter) });

  const run = async (fn: () => Promise<unknown>, msg: string) => {
    try {
      await fn();
      notifySuccess(msg);
    } catch (e) {
      notifyError(e);
    } finally {
      await invalidate(['prd']);
    }
  };

  const columns: Column<Delay>[] = [
    {
      key: 'poNo',
      header: 'PO',
      render: (r) => (
        <Link to="/production/orders/$poId" params={{ poId: r.poId }}>
          {r.poNo}
        </Link>
      ),
      accessor: (r) => r.poNo,
    },
    { key: 'daysLate', header: 'Days late', align: 'right' },
    { key: 'lateAfter', header: 'Late after', render: (r) => formatDate(r.lateAfter) },
    {
      key: 'reasonCode',
      header: 'Reason',
      accessor: (r) => (r.reasonCode ? `${r.reasonCode}${r.reasonNote ? ` · ${r.reasonNote}` : ''}` : ''),
    },
    {
      key: 'penaltyAmount',
      header: 'Penalty',
      align: 'right',
      render: (r) => (r.penaltyAmount ? formatMoney(r.penaltyAmount, r.penaltyCurrency ?? 'INR') : '–'),
      accessor: (r) => Number(r.penaltyAmount ?? 0),
    },
    {
      key: 'penaltyStatus',
      header: 'Penalty status',
      render: (r) => (
        <Tooltip label={r.penaltyWarning ?? ''} disabled={!r.penaltyWarning}>
          <span>
            <StatusBadge status={r.penaltyStatus} />
          </span>
        </Tooltip>
      ),
    },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];

  return (
    <ListPage
      title="Production delays"
      description="Each late PO needs a reason, a penalty decision (confirm or waive) and then closure."
      label="Delays"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      rowActions={(d) =>
        d.status === 'open' && (
          <>
            {can('prd.delay.manage') && (
              <Button size="compact-xs" variant="subtle" onClick={() => setTarget({ d, act: 'reason' })}>
                Reason
              </Button>
            )}
            {can('prd.penalty.confirm') && d.penaltyStatus === 'calculated' && (
              <>
                <Button
                  size="compact-xs"
                  variant="subtle"
                  onClick={async () => {
                    if (
                      await confirm({
                        title: `Confirm penalty on ${d.poNo}?`,
                        message: `${formatMoney(d.penaltyAmount, d.penaltyCurrency ?? 'INR')} will be charged to the supplier when the delay closes.`,
                        confirmLabel: 'Confirm penalty',
                      })
                    )
                      await run(() => api.confirmPenalty(d.id), 'Penalty confirmed.');
                  }}
                >
                  Confirm penalty
                </Button>
                <Button size="compact-xs" variant="subtle" onClick={() => setTarget({ d, act: 'waive' })}>
                  Waive
                </Button>
              </>
            )}
            {can('prd.delay.manage') && d.reasonCode && d.penaltyStatus !== 'calculated' && (
              <Button
                size="compact-xs"
                variant="subtle"
                onClick={() => void run(() => api.closeDelay(d.id), 'Delay closed.')}
              >
                Close
              </Button>
            )}
          </>
        )
      }
      filters={
        <>
          <Select
            size="xs"
            label="Status"
            placeholder="Any"
            clearable
            data={['open', 'closed'].map((s) => ({ value: s, label: humanize(s) }))}
            value={status}
            onChange={setStatus}
          />
          <Select
            size="xs"
            label="Penalty"
            placeholder="Any"
            clearable
            data={['not_applicable', 'calculated', 'confirmed', 'waived', 'posted'].map((s) => ({
              value: s,
              label: humanize(s),
            }))}
            value={penaltyStatus}
            onChange={setPenaltyStatus}
          />
        </>
      }
    >
      <FormDrawer
        opened={target?.act === 'reason'}
        onClose={() => setTarget(null)}
        title={`Delay reason for ${target?.d.poNo ?? ''}`}
        fields={[
          { name: 'reasonCode', label: 'Reason code', required: true, uppercase: true },
          { name: 'note', label: 'Note', kind: 'textarea' },
        ]}
        initialValues={{ reasonCode: target?.d.reasonCode ?? '', note: target?.d.reasonNote ?? '' }}
        onSubmit={async (v) => {
          await api.setReason(target!.d.id, {
            reasonCode: String(v.reasonCode),
            ...(v.note ? { note: String(v.note) } : {}),
          });
          notifySuccess('Reason saved.');
          await invalidate(['prd']);
        }}
      />
      <FormDrawer
        opened={target?.act === 'waive'}
        onClose={() => setTarget(null)}
        title={`Waive penalty on ${target?.d.poNo ?? ''}`}
        fields={[{ name: 'note', label: 'Why is the penalty waived?', kind: 'textarea', required: true }]}
        initialValues={{ note: '' }}
        submitLabel="Waive penalty"
        onSubmit={async (v) => {
          await api.waivePenalty(target!.d.id, String(v.note));
          notifySuccess('Penalty waived.');
          await invalidate(['prd']);
        }}
      />
    </ListPage>
  );
}
