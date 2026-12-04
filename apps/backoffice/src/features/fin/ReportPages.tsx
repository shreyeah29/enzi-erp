import { Alert, Badge, Button, Code, Group, Select, Stack, Table, Text, TextInput } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { useApi } from '../../api/ApiProvider.js';
import { useAuth } from '../../auth/AuthProvider.js';
import {
  BackButton,
  type Column,
  DataGrid,
  ErrorAlert,
  formatDate,
  formatMoney,
  formatNumber,
  humanize,
  InfoGrid,
  isoToday,
  ListPage,
  PageHeader,
  QueryState,
  Section,
  StatusBadge,
  useAction,
  useConfirm,
} from '../../components/index.js';
import { useLegalEntityOptions } from '../org/hooks.js';
import { AGEING_BUCKETS, type CloseCheck, type IcInvoice, type IcInvoiceLine, useFinApi } from './api.js';
import { useEntityFilter } from './shared.js';

// ---------------------------------------------------------------- intercompany

/** Intercompany invoices (cost-plus transfer pricing, SG to IN), seller or buyer side. */
export function IntercompanyInvoicesPage() {
  const fin = useFinApi();
  const navigate = useNavigate();
  const le = useLegalEntityOptions();
  const [legalEntityId, setLegalEntityId] = useState<string | null>(null);
  const q = useQuery({
    queryKey: ['fin', 'ic', legalEntityId],
    queryFn: () => fin.icInvoices(legalEntityId ?? undefined),
  });
  const name = (id: string) => le.byId.get(id)?.code ?? id.slice(0, 8);
  const columns: Column<IcInvoice>[] = [
    {
      key: 'icInvoiceNo',
      header: 'Invoice',
      render: (r) => <Code>{r.icInvoiceNo}</Code>,
      accessor: (r) => r.icInvoiceNo,
    },
    { key: 'seller', header: 'Seller', accessor: (r) => name(r.sellerEntityId) },
    { key: 'buyer', header: 'Buyer', accessor: (r) => name(r.buyerEntityId) },
    {
      key: 'invoiceDate',
      header: 'Date',
      render: (r) => formatDate(r.invoiceDate),
      accessor: (r) => r.invoiceDate,
    },
    { key: 'markupPct', header: 'Mark-up %', align: 'right', accessor: (r) => Number(r.markupPct) },
    {
      key: 'total',
      header: 'Total',
      align: 'right',
      render: (r) => formatMoney(r.total, r.currency),
      accessor: (r) => Number(r.total),
    },
    {
      key: 'amountSettled',
      header: 'Settled',
      align: 'right',
      render: (r) => formatMoney(r.amountSettled, r.currency),
      accessor: (r) => Number(r.amountSettled),
    },
    { key: 'status', header: 'Status', render: (r) => <StatusBadge status={r.status} /> },
  ];
  return (
    <ListPage
      title="Intercompany invoices"
      description="Cost-plus invoices between ENZI entities, raised when stock moves between them."
      label="Intercompany invoices"
      rows={q.data}
      loading={q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(r) => r.id}
      onRowClick={(r) => void navigate({ to: '/finance/intercompany/$id', params: { id: r.id } })}
      filters={
        <Select
          size="xs"
          label="Legal entity"
          placeholder="All"
          clearable
          data={le.options}
          value={legalEntityId}
          onChange={setLegalEntityId}
          w={260}
        />
      }
    />
  );
}

export function IntercompanyInvoiceDetailPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const fin = useFinApi();
  const le = useLegalEntityOptions();
  const q = useQuery({ queryKey: ['fin', 'ic-invoice', id], queryFn: () => fin.icInvoice(id) });
  const name = (eid: string) => {
    const e = le.byId.get(eid);
    return e ? `${e.code} · ${e.name}` : eid.slice(0, 8);
  };
  return (
    <QueryState query={q}>
      {(inv) => {
        const columns: Column<IcInvoiceLine>[] = [
          { key: 'lineNo', header: '#', align: 'right' },
          {
            key: 'skuId',
            header: 'SKU',
            render: (l) => <Code>{l.skuId.slice(0, 8)}</Code>,
            accessor: (l) => l.skuId,
          },
          {
            key: 'qty',
            header: 'Qty',
            align: 'right',
            render: (l) => formatNumber(l.qty),
            accessor: (l) => Number(l.qty),
          },
          {
            key: 'unitCost',
            header: 'Unit cost',
            align: 'right',
            render: (l) => formatMoney(l.unitCost, inv.currency),
            accessor: (l) => Number(l.unitCost),
          },
          {
            key: 'unitPrice',
            header: 'Unit price',
            align: 'right',
            render: (l) => formatMoney(l.unitPrice, inv.currency),
            accessor: (l) => Number(l.unitPrice),
          },
          {
            key: 'amount',
            header: 'Amount',
            align: 'right',
            render: (l) => formatMoney(l.amount, inv.currency),
            accessor: (l) => Number(l.amount),
          },
        ];
        return (
          <Stack>
            <PageHeader
              title={`Intercompany invoice ${inv.icInvoiceNo}`}
              description={`${name(inv.sellerEntityId)} to ${name(inv.buyerEntityId)}`}
              actions={
                <>
                  <StatusBadge status={inv.status} />
                  <BackButton to="/finance/intercompany" />
                </>
              }
            />
            <InfoGrid
              items={[
                ['Invoice date', formatDate(inv.invoiceDate)],
                ['Method', `${humanize(inv.transferPriceMethod)} ${formatNumber(inv.markupPct)}%`],
                ['Total', formatMoney(inv.total, inv.currency)],
                ['Settled', formatMoney(inv.amountSettled, inv.currency)],
                ['Seller FX rate', inv.sellerFxRate],
                ['Buyer FX rate', inv.buyerFxRate],
                [
                  'Seller journal',
                  inv.sellerJournalId ? (
                    <Link to="/finance/journals/$id" params={{ id: inv.sellerJournalId }}>
                      Open
                    </Link>
                  ) : null,
                ],
                [
                  'Buyer journal',
                  inv.buyerJournalId ? (
                    <Link to="/finance/journals/$id" params={{ id: inv.buyerJournalId }}>
                      Open
                    </Link>
                  ) : null,
                ],
              ]}
            />
            <DataGrid
              label="Intercompany invoice lines"
              rows={inv.lines}
              columns={columns}
              rowKey={(l) => l.id}
            />
          </Stack>
        );
      }}
    </QueryState>
  );
}

// ---------------------------------------------------------------- trial balance

export function TrialBalancePage() {
  const fin = useFinApi();
  const { legalEntityId, select } = useEntityFilter();
  const [asOf, setAsOf] = useState(isoToday());
  const [from, setFrom] = useState('');
  const params = legalEntityId && asOf ? { legalEntityId, asOf, ...(from ? { from } : {}) } : null;
  const q = useQuery({
    queryKey: ['fin', 'trial-balance', params],
    queryFn: () => fin.trialBalance(params!),
    enabled: !!params,
  });
  const tb = q.data;
  type Line = NonNullable<typeof tb>['lines'][number];
  const cur = tb?.currency;
  const columns: Column<Line>[] = [
    { key: 'code', header: 'Account', render: (l) => <Code>{l.code}</Code>, accessor: (l) => l.code },
    { key: 'name', header: 'Name' },
    {
      key: 'accountType',
      header: 'Type',
      render: (l) => humanize(l.accountType),
      accessor: (l) => l.accountType,
    },
    {
      key: 'debit',
      header: 'Debits',
      align: 'right',
      render: (l) => formatMoney(l.debit, cur),
      accessor: (l) => Number(l.debit),
    },
    {
      key: 'credit',
      header: 'Credits',
      align: 'right',
      render: (l) => formatMoney(l.credit, cur),
      accessor: (l) => Number(l.credit),
    },
    {
      key: 'balanceDebit',
      header: 'Balance Dr',
      align: 'right',
      render: (l) => (Number(l.balanceDebit) ? formatMoney(l.balanceDebit, cur) : ''),
      accessor: (l) => Number(l.balanceDebit),
    },
    {
      key: 'balanceCredit',
      header: 'Balance Cr',
      align: 'right',
      render: (l) => (Number(l.balanceCredit) ? formatMoney(l.balanceCredit, cur) : ''),
      accessor: (l) => Number(l.balanceCredit),
    },
  ];
  return (
    <ListPage
      title="Trial balance"
      description="Posted journals per legal entity, in its functional currency."
      label="Trial balance"
      rows={params ? tb?.lines : []}
      loading={!!params && q.isPending}
      error={q.error}
      columns={columns}
      rowKey={(l) => l.accountId}
      pageSize={200}
      filters={
        <>
          {select}
          <TextInput
            size="xs"
            type="date"
            label="From"
            value={from}
            onChange={(e) => setFrom(e.currentTarget.value)}
          />
          <TextInput
            size="xs"
            type="date"
            label="As of"
            value={asOf}
            onChange={(e) => setAsOf(e.currentTarget.value)}
          />
        </>
      }
    >
      {tb && (
        <Group>
          <Text fz="sm">
            Total Dr <b>{formatMoney(tb.totalDebit, cur)}</b> · Total Cr{' '}
            <b>{formatMoney(tb.totalCredit, cur)}</b>
          </Text>
          <Badge color={tb.balanced ? 'green' : 'red'} variant="light">
            {tb.balanced ? 'Balanced' : 'Out of balance'}
          </Badge>
        </Group>
      )}
    </ListPage>
  );
}

// ---------------------------------------------------------------- AP ageing

const BUCKET_LABEL: Record<(typeof AGEING_BUCKETS)[number], string> = {
  current: 'Current',
  d1_30: '1–30 days',
  d31_60: '31–60 days',
  d61_90: '61–90 days',
  d90_plus: '90+ days',
};

export function ApAgeingPage() {
  const fin = useFinApi();
  const { legalEntityId, select } = useEntityFilter();
  const [asOf, setAsOf] = useState(isoToday());
  const params = legalEntityId && asOf ? { legalEntityId, asOf } : null;
  const q = useQuery({
    queryKey: ['fin', 'ap-ageing', params],
    queryFn: () => fin.apAgeing(params!),
    enabled: !!params,
  });
  const a = q.data;
  type Supplier = NonNullable<typeof a>['suppliers'][number];
  type Line = NonNullable<typeof a>['lines'][number];
  const cur = a?.currency;
  const supplierCols: Column<Supplier>[] = [
    { key: 'partyName', header: 'Supplier / entity' },
    ...AGEING_BUCKETS.map((b): Column<Supplier> => ({
      key: b,
      header: BUCKET_LABEL[b],
      align: 'right',
      render: (s) => (Number(s.buckets[b]) ? formatMoney(s.buckets[b], cur) : ''),
      accessor: (s) => Number(s.buckets[b]),
    })),
    {
      key: 'total',
      header: 'Total',
      align: 'right',
      render: (s) => formatMoney(sum(Object.values(s.buckets)), cur),
      accessor: (s) => sum(Object.values(s.buckets)),
    },
  ];
  const lineCols: Column<Line>[] = [
    { key: 'docNo', header: 'Document', accessor: (l) => l.docNo },
    { key: 'kind', header: 'Kind', render: (l) => humanize(l.kind), accessor: (l) => l.kind },
    { key: 'partyName', header: 'Supplier / entity' },
    { key: 'dueDate', header: 'Due', render: (l) => formatDate(l.dueDate), accessor: (l) => l.dueDate },
    { key: 'daysPastDue', header: 'Days past due', align: 'right' },
    { key: 'bucket', header: 'Bucket', render: (l) => BUCKET_LABEL[l.bucket], accessor: (l) => l.bucket },
    {
      key: 'openTxn',
      header: 'Open',
      align: 'right',
      render: (l) => formatMoney(l.openTxn, l.currency),
      accessor: (l) => Number(l.openTxn),
    },
    {
      key: 'openFunctional',
      header: `Open (${cur ?? 'functional'})`,
      align: 'right',
      render: (l) => formatMoney(l.openFunctional, cur),
      accessor: (l) => Number(l.openFunctional),
    },
  ];
  return (
    <Stack gap="xs">
      <PageHeader
        title="AP ageing"
        description="Open payables by days past due, including intercompany payables."
      />
      <Group gap="sm" align="flex-end">
        {select}
        <TextInput
          size="xs"
          type="date"
          label="As of"
          value={asOf}
          onChange={(e) => setAsOf(e.currentTarget.value)}
        />
      </Group>
      {q.error ? <ErrorAlert error={q.error} /> : null}
      {a && (
        <InfoGrid
          cols={6}
          items={[
            ...AGEING_BUCKETS.map((b): [string, string] => [BUCKET_LABEL[b], formatMoney(a.totals[b], cur)]),
            ['Total', formatMoney(a.total, cur)],
          ]}
        />
      )}
      <Section title="By supplier">
        <DataGrid
          label="AP ageing by supplier"
          rows={params ? a?.suppliers : []}
          loading={!!params && q.isPending}
          columns={supplierCols}
          rowKey={(s) => s.partyId}
          searchable={false}
        />
      </Section>
      <Section title="Open items">
        <DataGrid
          label="AP ageing open items"
          rows={params ? a?.lines : []}
          columns={lineCols}
          rowKey={(l) => l.id}
        />
      </Section>
    </Stack>
  );
}

const sum = (xs: string[]) => xs.reduce((s, x) => s + Number(x), 0);

// ---------------------------------------------------------------- period close

const CHECK_COLOR = { pass: 'green', fail: 'red', skipped: 'gray' } as const;

/** Period close checklist (spec §6.16): blocking checks must pass before a soft-closed period can be closed. */
export function PeriodClosePage() {
  const api = useApi();
  const fin = useFinApi();
  const { can } = useAuth();
  const confirm = useConfirm();
  const { legalEntityId, select } = useEntityFilter();
  const [periodId, setPeriodId] = useState<string | null>(null);
  const periods = useQuery({
    queryKey: ['org', 'fiscal-periods', legalEntityId],
    queryFn: () => api.org.fiscalPeriods(legalEntityId!),
    enabled: !!legalEntityId,
  });
  // Default to the earliest period that is not closed yet.
  useEffect(() => {
    setPeriodId(null);
  }, [legalEntityId]);
  useEffect(() => {
    if (!periodId && periods.data?.length) {
      const sorted = [...periods.data].sort((a, b) => a.startDate.localeCompare(b.startDate));
      setPeriodId((sorted.find((p) => p.status !== 'closed') ?? sorted[sorted.length - 1])!.id);
    }
  }, [periodId, periods.data]);
  const period = periods.data?.find((p) => p.id === periodId);
  const list = useQuery({
    queryKey: ['fin', 'close-checklist', periodId, legalEntityId],
    queryFn: () => fin.closeChecklist(periodId!, legalEntityId!),
    enabled: !!periodId && !!legalEntityId,
  });
  const inv = {
    invalidate: [
      ['fin', 'close-checklist'],
      ['org', 'fiscal-periods'],
    ],
  };
  const softClose = useAction(() => fin.softClose(periodId!, legalEntityId!), {
    success: 'Period soft-closed.',
    ...inv,
  });
  const close = useAction(() => fin.closePeriod(periodId!, legalEntityId!), {
    success: 'Period closed.',
    ...inv,
  });
  const closer = can('fin.period.close');

  const columns: Column<CloseCheck>[] = [
    {
      key: 'status',
      header: 'Result',
      render: (c) => (
        <Badge size="sm" variant="light" color={CHECK_COLOR[c.status]}>
          {humanize(c.status)}
        </Badge>
      ),
    },
    { key: 'label', header: 'Check' },
    { key: 'blocking', header: 'Blocking', accessor: (c) => (c.blocking ? 'Yes' : 'No') },
    { key: 'detail', header: 'Detail', render: (c) => <CheckDetail detail={c.detail} />, sortable: false },
  ];

  return (
    <Stack gap="xs">
      <PageHeader
        title="Period close"
        description="Soft-close the period, clear the blocking checks, then close it."
        actions={
          period && closer ? (
            <>
              {period.status === 'open' && (
                <Button
                  size="xs"
                  variant="default"
                  loading={softClose.isPending}
                  onClick={async () => {
                    if (
                      await confirm({
                        title: `Soft-close ${period.fiscalYear}/${period.periodNo}?`,
                        message: 'Only Finance can post into a soft-closed period.',
                        confirmLabel: 'Soft-close',
                      })
                    )
                      softClose.mutate(undefined);
                  }}
                >
                  Soft-close
                </Button>
              )}
              {period.status === 'soft_closed' && (
                <Button
                  size="xs"
                  disabled={!list.data?.ready}
                  loading={close.isPending}
                  onClick={async () => {
                    if (
                      await confirm({
                        title: `Close ${period.fiscalYear}/${period.periodNo}?`,
                        message: 'No postings will be accepted into a closed period.',
                        confirmLabel: 'Close period',
                        danger: true,
                      })
                    )
                      close.mutate(undefined);
                  }}
                >
                  Close period
                </Button>
              )}
            </>
          ) : undefined
        }
      />
      <Group gap="sm" align="flex-end">
        {select}
        <Select
          size="xs"
          label="Period"
          data={[...(periods.data ?? [])]
            .sort((a, b) => a.startDate.localeCompare(b.startDate))
            .map((p) => ({
              value: p.id,
              label: `${p.fiscalYear}/${p.periodNo} (${formatDate(p.startDate)} – ${formatDate(p.endDate)})`,
            }))}
          value={periodId}
          onChange={setPeriodId}
          allowDeselect={false}
          w={320}
        />
        {period && <StatusBadge status={period.status} />}
      </Group>
      <QueryState query={list}>
        {(cl) => (
          <Stack gap="xs">
            <Alert color={cl.ready ? 'green' : 'orange'}>
              {cl.ready
                ? 'All blocking checks pass. The period can be closed once it is soft-closed.'
                : 'Some blocking checks fail. Resolve them before closing the period.'}
            </Alert>
            <DataGrid
              label="Close checklist"
              rows={cl.checks}
              columns={columns}
              rowKey={(c) => c.code}
              searchable={false}
            />
          </Stack>
        )}
      </QueryState>
    </Stack>
  );
}

function CheckDetail({ detail }: { detail: unknown }) {
  if (detail === null || detail === undefined) return null;
  if (typeof detail === 'string') return <Text fz="xs">{detail}</Text>;
  if (Array.isArray(detail)) {
    if (!detail.length) return null;
    return (
      <Table fz="xs" withRowBorders={false}>
        <Table.Tbody>
          {detail.slice(0, 10).map((d, i) => (
            <Table.Tr key={i}>
              <Table.Td>
                {typeof d === 'object' && d ? Object.values(d as object).join(' · ') : String(d)}
              </Table.Td>
            </Table.Tr>
          ))}
          {detail.length > 10 && (
            <Table.Tr>
              <Table.Td c="dimmed">and {detail.length - 10} more</Table.Td>
            </Table.Tr>
          )}
        </Table.Tbody>
      </Table>
    );
  }
  if (typeof detail === 'object')
    return (
      <Text fz="xs">
        {Object.entries(detail as Record<string, unknown>)
          .map(([k, v]) => `${humanize(k)}: ${String(v)}`)
          .join(' · ')}
      </Text>
    );
  return <Text fz="xs">{String(detail)}</Text>;
}
