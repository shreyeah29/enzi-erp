import { Badge, Button, Code, Group, NumberInput, Select, Stack, Switch, Table, Text } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { useApi } from '../../api/ApiProvider.js';
import { useAuth } from '../../auth/AuthProvider.js';
import {
  BackButton,
  type Column,
  DataGrid,
  ErrorAlert,
  FormDrawer,
  formatDate,
  formatDateTime,
  formatNumber,
  humanize,
  InfoGrid,
  ListPage,
  notifyError,
  notifySuccess,
  PageHeader,
  QueryState,
  Section,
  shortId,
  StatusBadge,
  useAction,
  useConfirm,
} from '../../components/index.js';
import { options, useInvalidate, useLocationOptions } from '../org/hooks.js';
import {
  type AllocationPlan,
  type AllocationPlanDetail,
  type ReplenishmentLine,
  type ReplenishmentRun,
  type StockNorm,
  useRplApi,
} from './api.js';

/** Location code for an id, falling back to a short id when locations are not visible. */
function useLocationLabel() {
  const { byId } = useLocationOptions();
  return (id: string | null | undefined) => {
    if (!id) return '';
    const l = byId.get(id);
    return l ? l.code : shortId(id);
  };
}

// ------------------------------------------------------------------ stock norms

/** Style × size min/max entry for one or more stores (OD-40 quantity grid). */
function NormGridEntry({ onSaved }: { onSaved: () => void }) {
  const api = useApi();
  const rpl = useRplApi();
  const locations = useLocationOptions();
  const [locationIds, setLocationIds] = useState<string | null>(null);
  const [styleId, setStyleId] = useState<string | null>(null);
  const [values, setValues] = useState<Record<string, { minQty: number | ''; maxQty: number | '' }>>({});
  const [busy, setBusy] = useState(false);
  const styles = useQuery({ queryKey: ['pim', 'styles', {}], queryFn: () => api.pim.styles() });
  const style = useQuery({
    queryKey: ['pim', 'style', styleId],
    queryFn: () => api.pim.style(styleId!),
    enabled: !!styleId,
  });
  const sizes = style.data
    ? [...new Map(style.data.skus.map((k) => [k.sizeCode, k.sortOrder])).entries()]
        .sort((a, b) => a[1] - b[1])
        .map(([k]) => k)
    : [];
  const save = async () => {
    const filled = sizes
      .map((z) => ({ sizeCode: z, minQty: values[z]?.minQty, maxQty: values[z]?.maxQty }))
      .filter((x) => x.minQty !== undefined && x.minQty !== '' && x.maxQty !== undefined && x.maxQty !== '');
    if (!locationIds || !styleId || !filled.length) return;
    setBusy(true);
    try {
      const r = await rpl.upsertNorms({ locationIds: [locationIds], grids: [{ styleId, sizes: filled }] });
      notifySuccess(`${r.written} norms saved.`);
      setValues({});
      onSaved();
    } catch (e) {
      notifyError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section title="Set norms by style and size">
      <Group align="flex-end">
        <Select
          size="xs"
          label="Store"
          searchable
          data={locations.options}
          value={locationIds}
          onChange={setLocationIds}
        />
        <Select
          size="xs"
          label="Style"
          searchable
          w={280}
          data={(styles.data ?? []).map((s) => ({ value: s.id, label: `${s.styleCode} · ${s.name}` }))}
          value={styleId}
          onChange={(v) => {
            setStyleId(v);
            setValues({});
          }}
        />
      </Group>
      {sizes.length > 0 && (
        <Table fz="xs" withTableBorder withColumnBorders aria-label="Norm grid" w="auto">
          <Table.Thead>
            <Table.Tr>
              <Table.Th />
              {sizes.map((z) => (
                <Table.Th key={z} style={{ textAlign: 'center' }}>
                  {z}
                </Table.Th>
              ))}
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {(['minQty', 'maxQty'] as const).map((f) => (
              <Table.Tr key={f}>
                <Table.Th>{f === 'minQty' ? 'Min' : 'Max'}</Table.Th>
                {sizes.map((z) => (
                  <Table.Td key={z}>
                    <NumberInput
                      size="xs"
                      w={64}
                      min={0}
                      hideControls
                      allowDecimal={false}
                      aria-label={`${f === 'minQty' ? 'Min' : 'Max'} ${z}`}
                      value={values[z]?.[f] ?? ''}
                      onChange={(v) =>
                        setValues((s) => ({
                          ...s,
                          [z]: { minQty: '', maxQty: '', ...s[z], [f]: v === '' ? '' : Number(v) },
                        }))
                      }
                    />
                  </Table.Td>
                ))}
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
      <Group>
        <Button size="xs" loading={busy} disabled={!locationIds || !styleId} onClick={() => void save()}>
          Save norms
        </Button>
        <Text fz="xs" c="dimmed">
          Applies to every colourway of the style at the store.
        </Text>
      </Group>
    </Section>
  );
}

export function StockNormsPage() {
  const rpl = useRplApi();
  const { can } = useAuth();
  const confirm = useConfirm();
  const invalidate = useInvalidate();
  const locations = useLocationOptions();
  const loc = useLocationLabel();
  const [locationId, setLocationId] = useState<string | null>(null);
  const [entering, setEntering] = useState(false);
  const filter = { locationId: locationId ?? undefined };
  const q = useQuery({ queryKey: ['rpl', 'norms', filter], queryFn: () => rpl.norms(filter) });
  const manage = can('rpl.norm.manage');

  const columns: Column<StockNorm>[] = [
    { key: 'locationId', header: 'Store', accessor: (r) => loc(r.locationId) },
    // The norms endpoint returns SKU ids only (no SKU code join).
    { key: 'skuId', header: 'SKU', render: (r) => <Code>{shortId(r.skuId)}</Code>, accessor: (r) => r.skuId },
    { key: 'minQty', header: 'Min', align: 'right' },
    { key: 'maxQty', header: 'Max', align: 'right' },
    {
      key: 'validFrom',
      header: 'Valid from',
      render: (r) => formatDate(r.validFrom),
      accessor: (r) => r.validFrom,
    },
  ];

  return (
    <Stack gap="xs">
      {entering && manage && <NormGridEntry onSaved={() => void invalidate(['rpl', 'norms'])} />}
      <ListPage
        title="Stock norms"
        description="Store min / max per SKU that drive replenishment."
        label="Stock norms"
        rows={q.data}
        loading={q.isPending}
        error={q.error}
        columns={columns}
        rowKey={(r) => r.id}
        actions={
          manage && (
            <Button
              size="xs"
              variant={entering ? 'default' : 'filled'}
              onClick={() => setEntering((v) => !v)}
            >
              {entering ? 'Close grid entry' : 'Set norms'}
            </Button>
          )
        }
        rowActions={
          manage
            ? (r) => (
                <Button
                  size="compact-xs"
                  variant="subtle"
                  color="red"
                  onClick={async () => {
                    if (
                      await confirm({
                        title: 'Delete norm?',
                        message: 'The SKU is no longer replenished at this store.',
                        confirmLabel: 'Delete',
                        danger: true,
                      })
                    ) {
                      try {
                        await rpl.deleteNorm(r.id);
                        notifySuccess('Norm deleted.');
                      } catch (e) {
                        notifyError(e);
                      }
                      await invalidate(['rpl', 'norms']);
                    }
                  }}
                >
                  Delete
                </Button>
              )
            : undefined
        }
        filters={
          <Select
            size="xs"
            label="Store"
            placeholder="All"
            clearable
            searchable
            data={locations.options}
            value={locationId}
            onChange={setLocationId}
          />
        }
      />
    </Stack>
  );
}

// ------------------------------------------------------------------ replenishment runs

export function ReplenishmentRunsPage() {
  const rpl = useRplApi();
  const { can } = useAuth();
  const navigate = useNavigate();
  const invalidate = useInvalidate();
  const locations = useLocationOptions();
  const loc = useLocationLabel();
  const [status, setStatus] = useState<string | null>('proposed');
  const [starting, setStarting] = useState(false);
  const filter = { status: status ?? undefined };
  const q = useQuery({ queryKey: ['rpl', 'runs', filter], queryFn: () => rpl.runs(filter) });

  const columns: Column<ReplenishmentRun>[] = [
    { key: 'runNo', header: 'Run', render: (r) => <Code>{r.runNo}</Code>, accessor: (r) => r.runNo },
    { key: 'runAt', header: 'Run at', render: (r) => formatDateTime(r.runAt), accessor: (r) => r.runAt },
    { key: 'trigger', header: 'Trigger', render: (r) => humanize(r.trigger), accessor: (r) => r.trigger },
    { key: 'sourceLocationId', header: 'Source', accessor: (r) => loc(r.sourceLocationId) },
    { key: 'lineCount', header: 'Lines', align: 'right', accessor: (r) => r.lineCount ?? 0 },
    {
      key: 'proposedUnits',
      header: 'Proposed units',
      align: 'right',
      render: (r) => formatNumber(r.proposedUnits ?? 0),
      accessor: (r) => r.proposedUnits ?? 0,
    },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];

  return (
    <ListPage
      title="Replenishment"
      description="Proposed store replenishment from the warehouse: review, adjust and approve."
      label="Replenishment runs"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={(r) => void navigate({ to: '/inventory/replenishment/$id', params: { id: r.id } })}
      actions={
        can('rpl.run.manage') && (
          <Button size="xs" onClick={() => setStarting(true)}>
            Run now
          </Button>
        )
      }
      filters={
        <Select
          size="xs"
          label="Status"
          placeholder="Any"
          clearable
          data={options(['proposed', 'approved', 'converted', 'discarded'], humanize)}
          value={status}
          onChange={setStatus}
        />
      }
    >
      <FormDrawer
        opened={starting}
        onClose={() => setStarting(false)}
        title="Start a replenishment run"
        fields={[
          {
            name: 'sourceLocationId',
            label: 'Source warehouse',
            kind: 'select',
            required: true,
            options: locations.options,
          },
          {
            name: 'rankingWindowDays',
            label: 'Sales ranking window (days)',
            kind: 'number',
            min: 1,
            max: 365,
          },
          { name: 'note', label: 'Note', kind: 'textarea' },
        ]}
        initialValues={{ sourceLocationId: null, rankingWindowDays: '', note: '' }}
        submitLabel="Run"
        onSubmit={async (v) => {
          const r = await rpl.startRun(v);
          notifySuccess(`Run ${r.runNo} proposed.`);
          await invalidate(['rpl', 'runs']);
          void navigate({ to: '/inventory/replenishment/$id', params: { id: r.id } });
        }}
      />
    </ListPage>
  );
}

export function ReplenishmentRunDetailPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const rpl = useRplApi();
  const { can } = useAuth();
  const confirm = useConfirm();
  const loc = useLocationLabel();
  const [shortageOnly, setShortageOnly] = useState(false);
  const [edits, setEdits] = useState<Record<string, number>>({});
  const lq = { shortageOnly: shortageOnly || undefined };
  const q = useQuery({ queryKey: ['rpl', 'run', id, lq], queryFn: () => rpl.run(id, lq) });
  const summary = useQuery({ queryKey: ['rpl', 'run', id, 'summary'], queryFn: () => rpl.runSummary(id) });
  const inv = [['rpl']];
  const save = useAction(
    () =>
      rpl.editRunLines(
        id,
        Object.entries(edits).map(([lineId, approvedQty]) => ({ lineId, approvedQty })),
      ),
    { success: 'Approved quantities saved.', invalidate: inv },
  );
  const approve = useAction(() => rpl.approveRun(id), {
    success: (r) => `Run ${r.runNo} approved; transfers created.`,
    invalidate: [['rpl'], ['inv']],
  });
  const discard = useAction(() => rpl.discardRun(id), { success: 'Run discarded.', invalidate: inv });

  return (
    <QueryState query={q}>
      {(run) => {
        const allowed = new Set(run.allowedActions);
        // Lines are edited while the run is proposed (rpl.run.manage); approve / discard need rpl.run.approve.
        const editable = run.status === 'proposed' && can('rpl.run.manage');
        const dirty = Object.keys(edits).length > 0;
        const columns: Column<ReplenishmentLine>[] = [
          { key: 'locationId', header: 'Store', accessor: (l) => loc(l.locationId) },
          {
            key: 'skuId',
            header: 'SKU',
            render: (l) => <Code>{shortId(l.skuId)}</Code>,
            accessor: (l) => l.skuId,
          },
          { key: 'salesRank', header: 'Rank', align: 'right' },
          { key: 'onHand', header: 'On hand', align: 'right' },
          { key: 'inTransit', header: 'In transit', align: 'right' },
          { key: 'minMax', header: 'Min / max', accessor: (l) => `${l.minQty} / ${l.maxQty}` },
          { key: 'needQty', header: 'Need', align: 'right' },
          { key: 'warehouseFree', header: 'WH free', align: 'right' },
          {
            key: 'proposedQty',
            header: 'Proposed',
            align: 'right',
            render: (l) => (
              <Group gap={4} justify="flex-end" wrap="nowrap">
                {l.proposedQty}
                {l.reasonTrace.shortage && (
                  <Badge size="xs" color="orange">
                    Short
                  </Badge>
                )}
              </Group>
            ),
          },
          {
            key: 'approvedQty',
            header: 'Approved',
            align: 'right',
            accessor: (l) => edits[l.id] ?? l.approvedQty ?? l.proposedQty,
            render: (l) =>
              editable ? (
                <NumberInput
                  size="xs"
                  w={72}
                  min={0}
                  hideControls
                  allowDecimal={false}
                  aria-label={`Approved quantity line ${shortId(l.id)}`}
                  value={edits[l.id] ?? l.approvedQty ?? l.proposedQty}
                  onChange={(v) => setEdits((e) => ({ ...e, [l.id]: Number(v || 0) }))}
                />
              ) : (
                String(l.approvedQty ?? '–')
              ),
          },
        ];
        return (
          <Stack>
            <PageHeader
              title={`Replenishment ${run.runNo}`}
              description={`From ${loc(run.sourceLocationId)} · ${humanize(run.trigger)} · ${formatDateTime(run.runAt)}`}
              actions={
                <>
                  <StatusBadge status={run.status} />
                  {editable && (
                    <Button
                      size="xs"
                      variant="light"
                      disabled={!dirty}
                      loading={save.isPending}
                      onClick={() => save.mutate(undefined, { onSuccess: () => setEdits({}) })}
                    >
                      Save quantities
                    </Button>
                  )}
                  {allowed.has('approve') && can('rpl.run.approve') && (
                    <Button
                      size="xs"
                      loading={approve.isPending}
                      disabled={dirty}
                      title={dirty ? 'Save your quantity changes first' : undefined}
                      onClick={async () => {
                        if (
                          await confirm({
                            title: `Approve ${run.runNo}?`,
                            message: 'Transfer orders are created from the approved quantities.',
                            confirmLabel: 'Approve',
                          })
                        )
                          approve.mutate(undefined);
                      }}
                    >
                      Approve
                    </Button>
                  )}
                  {allowed.has('discard') && can('rpl.run.approve') && (
                    <Button
                      size="xs"
                      color="red"
                      variant="light"
                      onClick={async () => {
                        if (
                          await confirm({
                            title: `Discard ${run.runNo}?`,
                            message: 'No transfers are created.',
                            confirmLabel: 'Discard',
                            danger: true,
                          })
                        )
                          discard.mutate(undefined);
                      }}
                    >
                      Discard
                    </Button>
                  )}
                  <BackButton to="/inventory/replenishment" />
                </>
              }
            />
            {summary.isError ? (
              <ErrorAlert error={summary.error} />
            ) : (
              summary.data && (
                <Section title="Fill rate by store">
                  <Table fz="sm" aria-label="Fill rate by store">
                    <Table.Thead>
                      <Table.Tr>
                        <Table.Th>Store</Table.Th>
                        <Table.Th ta="right">Lines</Table.Th>
                        <Table.Th ta="right">Need</Table.Th>
                        <Table.Th ta="right">Proposed</Table.Th>
                        <Table.Th ta="right">Approved</Table.Th>
                        <Table.Th ta="right">Short lines</Table.Th>
                        <Table.Th ta="right">Fill rate</Table.Th>
                      </Table.Tr>
                    </Table.Thead>
                    <Table.Tbody>
                      {summary.data.stores.map((s) => (
                        <Table.Tr key={s.locationId}>
                          <Table.Td>{loc(s.locationId)}</Table.Td>
                          <Table.Td ta="right">{s.lines}</Table.Td>
                          <Table.Td ta="right">{s.need}</Table.Td>
                          <Table.Td ta="right">{s.proposed}</Table.Td>
                          <Table.Td ta="right">{s.approved ?? '–'}</Table.Td>
                          <Table.Td ta="right">{s.shortageLines}</Table.Td>
                          <Table.Td ta="right">
                            {Math.round((s.approvedFillRate ?? s.proposedFillRate) * 100)}%
                          </Table.Td>
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                </Section>
              )
            )}
            {run.note && (
              <Text fz="sm" c="dimmed">
                Note: {run.note}
              </Text>
            )}
            <Switch
              size="xs"
              label="Shortage lines only"
              checked={shortageOnly}
              onChange={(e) => setShortageOnly(e.currentTarget.checked)}
            />
            <DataGrid label="Replenishment lines" rows={run.lines} columns={columns} rowKey={(l) => l.id} />
          </Stack>
        );
      }}
    </QueryState>
  );
}

// ------------------------------------------------------------------ allocation plans

export function AllocationPlansPage() {
  const rpl = useRplApi();
  const navigate = useNavigate();
  const loc = useLocationLabel();
  const [status, setStatus] = useState<string | null>(null);
  const filter = { status: status ?? undefined };
  const q = useQuery({ queryKey: ['rpl', 'plans', filter], queryFn: () => rpl.plans(filter) });
  const columns: Column<AllocationPlan>[] = [
    { key: 'planNo', header: 'Plan', render: (r) => <Code>{r.planNo}</Code>, accessor: (r) => r.planNo },
    { key: 'planType', header: 'Type', render: (r) => humanize(r.planType), accessor: (r) => r.planType },
    { key: 'locationId', header: 'Store', accessor: (r) => loc(r.locationId) },
    { key: 'sourceLocationId', header: 'Source', accessor: (r) => loc(r.sourceLocationId) },
    { key: 'lineCount', header: 'Lines', align: 'right', accessor: (r) => r.lineCount ?? 0 },
    { key: 'totalQty', header: 'Units', align: 'right', accessor: (r) => r.totalQty ?? 0 },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];
  return (
    <ListPage
      title="Allocation plans"
      description="Opening allocations for new stores and new drops."
      label="Allocation plans"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={(r) => void navigate({ to: '/inventory/allocation-plans/$id', params: { id: r.id } })}
      filters={
        <Select
          size="xs"
          label="Status"
          placeholder="Any"
          clearable
          data={options(['draft', 'approved', 'converted', 'cancelled'], humanize)}
          value={status}
          onChange={setStatus}
        />
      }
    />
  );
}

export function AllocationPlanDetailPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const rpl = useRplApi();
  const { can } = useAuth();
  const confirm = useConfirm();
  const loc = useLocationLabel();
  const q = useQuery({ queryKey: ['rpl', 'plan', id], queryFn: () => rpl.plan(id) });
  const approve = useAction(() => rpl.approvePlan(id), {
    success: (p) => `Plan ${p.planNo} approved.`,
    invalidate: [['rpl'], ['inv']],
  });
  const cancel = useAction(() => rpl.cancelPlan(id), { success: 'Plan cancelled.', invalidate: [['rpl']] });
  type Line = AllocationPlanDetail['lines'][number];
  const columns: Column<Line>[] = [
    { key: 'skuCode', header: 'SKU', accessor: (l) => l.skuCode ?? shortId(l.skuId) },
    { key: 'styleCode', header: 'Style', accessor: (l) => l.styleCode ?? '' },
    { key: 'colourCode', header: 'Colour', accessor: (l) => l.colourCode ?? '' },
    { key: 'sizeCode', header: 'Size', accessor: (l) => l.sizeCode ?? '' },
    { key: 'qty', header: 'Qty', align: 'right' },
  ];
  return (
    <QueryState query={q}>
      {(p) => {
        const allowed = new Set(p.allowedActions);
        return (
          <Stack>
            <PageHeader
              title={`Allocation plan ${p.planNo}`}
              description={`${humanize(p.planType)} · ${loc(p.sourceLocationId)} → ${loc(p.locationId)}`}
              actions={
                <>
                  <StatusBadge status={p.status} />
                  {allowed.has('approve') && can('rpl.plan.approve') && (
                    <Button
                      size="xs"
                      loading={approve.isPending}
                      onClick={async () => {
                        if (
                          await confirm({
                            title: `Approve ${p.planNo}?`,
                            message: 'The plan is released for transfer to the store.',
                            confirmLabel: 'Approve',
                          })
                        )
                          approve.mutate(undefined);
                      }}
                    >
                      Approve
                    </Button>
                  )}
                  {allowed.has('cancel') && can('rpl.plan.manage') && (
                    <Button size="xs" color="red" variant="light" onClick={() => cancel.mutate(undefined)}>
                      Cancel plan
                    </Button>
                  )}
                  <BackButton to="/inventory/allocation-plans" />
                </>
              }
            />
            <InfoGrid
              items={[
                ['Units', formatNumber(p.totalQty)],
                ['Lines', String(p.lines.length)],
                ['Approved', p.approvedAt ? formatDateTime(p.approvedAt) : null],
                ['Transfer', p.transferId ? shortId(p.transferId) : null],
              ]}
            />
            {p.demandBasisNote && (
              <Text fz="sm" c="dimmed">
                Demand basis: {p.demandBasisNote}
              </Text>
            )}
            <DataGrid label="Plan lines" rows={p.lines} columns={columns} rowKey={(l) => l.id} />
          </Stack>
        );
      }}
    </QueryState>
  );
}
